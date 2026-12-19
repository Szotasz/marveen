// /status collector (CMD920 3.5): every row is MEASURED and names its source.
//
// Rules:
//   - each row has its own try/catch: one throwing collector never takes the
//     others down; the broken row stays in the output with its error;
//   - what cannot be measured says so ("nem mérhető (<ok>)") and STAYS in the
//     output -- a vanished row would read as "nothing to report";
//   - nothing here touches the network. The Anthropic status is fetched by the
//     caller in parallel (routes/status.ts) and passed in, so a slow
//     status.claude.com never blocks the local rows, and `?only=system` stays
//     network-free.
//   - the local part is cached for 60 s.

import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync, statfsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { PROJECT_ROOT, STORE_DIR, MAIN_AGENT_ID, APP_TZ } from '../config.js'
import { readEnvFile } from '../env.js'
import { getDb, getDbFileSizeMb } from '../db.js'
import { resolveFromPath } from '../platform.js'
import {
  projectsDirFor,
  readActiveModelFromProjectDir,
  readContextTokensFromProjectDir,
} from './active-model.js'
import { configDirFor } from './main-transcript-root.js'
import { readConfiguredMainModel } from './channel-monitor.js'
import { readModelFallbackConfig } from './model-fallback-store.js'
import { readMarveenTelegramConfig } from './telegram.js'
import { resolveOwnerChatId } from '../owner-chat.js'
import { resolveOwnerIdentity, ownerUnsetNotice, readDiscordOwnerSetting, readSlackOwnerSetting, readSlackCommandWritesSetting, SLACK_COMMAND_WRITES_KEY } from '../owner-identity.js'
import { mainBotToken } from '../slack-notify.js'
import { channelStateDir } from '../channel-provider.js'
import { readGateConfig } from './context-restart-gate-store.js'
import { readQuotaSnapshot, DEFAULT_MAX_AGE_SEC, type QuotaSnapshot, type QuotaWindow } from './quota.js'
import { getAgentRunningSince } from './agent-process.js'
import { MAIN_CHANNELS_SESSION } from './main-agent.js'
import { listScheduledTasks } from './scheduled-tasks-io.js'
import { computeNextRun } from './cron.js'
import { RUN_BUCKETS, SEMVER_RE, MODEL_RE, FALLBACK_CHAIN_MAX } from './operator-health-facts.js'

const execFileAsync = promisify(execFile)

/**
 * OPSERVERTEXTEN1208 (Samu 92411 (A)): what a row measured, as a closed code and plain params, from the SAME
 * measurement as its Hungarian text. The operator page translates it; /status keeps the text. A param is a number
 * (a time in ms, a span in seconds, a whole percent), a boolean, null, a short identifier or a list of short
 * identifiers (Samu 92468): never free text (a path, an error message, an account name).
 */
export type HealthParam = string | number | boolean | null | string[] | number[]
export interface HealthFact {
  code: string
  params?: Record<string, HealthParam>
}

export interface StatusRow {
  label: string
  /** null only when the collector threw; see `error`. */
  value: string | null
  source: string
  error?: string
  /** See HealthFact; absent on a row whose collector gives text only. */
  fact?: HealthFact
}

/** A collector's answer: the text alone, or the text with what it measured (a branch without a fact says so). */
export type Measured = { text: string; fact?: HealthFact }
export type Collected = string | Measured

export interface StatusBlock {
  title: string
  rows: StatusRow[]
  /** See `formatSystemStatus`: the block is dropped, not just its rows blanked. */
  hideIfAllUnmeasurable?: boolean
}

export interface SystemStatus {
  generatedAt: number
  blocks: StatusBlock[]
}

export interface RowCollector {
  label: string
  source: string
  collect: () => Collected | Promise<Collected>
}

export interface BlockSpec {
  title: string
  rows: RowCollector[]
  /** See `formatSystemStatus`. */
  hideIfAllUnmeasurable?: boolean
}

export function notMeasurable(reason: string): string {
  return `nem mérhető (${reason})`
}

// Run every collector, isolating failures per row.
export async function runCollectors(specs: BlockSpec[], now = Date.now()): Promise<SystemStatus> {
  const blocks = await Promise.all(specs.map(async (b) => ({
    title: b.title,
    hideIfAllUnmeasurable: b.hideIfAllUnmeasurable,
    rows: await Promise.all(b.rows.map(async (r): Promise<StatusRow> => {
      try {
        const got = await r.collect()
        return typeof got === 'string'
          ? { label: r.label, value: got, source: r.source }
          : got.fact
            ? { label: r.label, value: got.text, source: r.source, fact: got.fact }
            : { label: r.label, value: got.text, source: r.source }
      } catch (err) {
        return { label: r.label, value: null, source: r.source, error: err instanceof Error ? err.message : String(err) }
      }
    })),
  })))
  return { generatedAt: now, blocks }
}

// ELSOKOR922 Phase 7 A-smoke, tulajdonosi visszajelzés (2026-09-22): a
// fejléc-elv szerint alapból egy nem mérhető SOR a helyén marad ("egy eltűnt
// sor úgy nézne ki, mintha nincs mit jelenteni"), de a KERET blokk a
// legtöbb (headless szerver-) telepítésen MINDHÁROM sorára ugyanazt a
// "nem mérhető"-t adja, állandóan -- itt a három ismételt sor maga a zaj,
// nem egy eltűnő jel. `hideIfAllUnmeasurable` ezért a BLOKKOT dobja, nem a
// sort: csak akkor, ha MINDEN sora "nem mérhető (" (egy valódi hiba -- null
// value -- NEM számít annak, az marad, mert az tényleg jel).
export function formatSystemStatus(status: SystemStatus, extraRows: Record<string, StatusRow[]> = {}): string {
  const out: string[] = []
  for (const b of status.blocks) {
    const rows = [...b.rows, ...(extraRows[b.title] ?? [])]
    if (b.hideIfAllUnmeasurable && rows.every(r => r.value?.startsWith('nem mérhető ('))) continue
    if (out.length) out.push('')
    out.push(b.title)
    for (const r of rows) {
      out.push(`${r.label}: ${r.value ?? `hiba (${r.error ?? 'ismeretlen'})`}`)
    }
  }
  return out.join('\n')
}

// ---- pure helpers (exported for tests) --------------------------------------

export function formatClock(ms: number, tz: string = APP_TZ): string {
  return new Intl.DateTimeFormat('hu-HU', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(ms))
}

export function formatDayClock(ms: number, tz: string = APP_TZ): string {
  return new Intl.DateTimeFormat('hu-HU', { timeZone: tz, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(ms))
}

export function formatDuration(sec: number): string {
  if (sec < 0) sec = 0
  if (sec < 3600) return `${Math.floor(sec / 60)} perce`
  if (sec < 48 * 3600) return `${Math.floor(sec / 3600)} órája`
  return `${Math.floor(sec / 86400)} napja`
}

// A span without the "ago" suffix: "12 perc", "3 óra", "2 nap".
export function formatSpan(sec: number): string {
  if (sec < 0) sec = 0
  if (sec < 3600) return `${Math.floor(sec / 60)} perc`
  if (sec < 48 * 3600) return `${Math.floor(sec / 3600)} óra`
  return `${Math.floor(sec / 86400)} nap`
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`
  return String(n)
}

// Measured ids differ in detail per model (claude-opus-5 undated,
// claude-haiku-4-5-20251001 dated) and the configured one may carry a `[1m]`
// suffix. Compare normalized, PRINT raw (CMD920 3.3).
export function normalizeModelId(id: string): string {
  return id.trim().replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '')
}

export function modelsDiffer(configured: string, measured: string): boolean {
  return normalizeModelId(configured) !== normalizeModelId(measured)
}

export interface TaskRunRow {
  status: string
  outcome: string | null
  completed_at: number | null
}

// task_runs broken down by how the run ENDED (utemezo-egeszseg-meres rule 1):
// a dispatched run is counted by its outcome, an undispatched one by its own
// status. skipped-precheck stays apart from skipped. Empty window -> "nincs
// adat", never "0 hiba".
export function summarizeTaskRuns(rows: TaskRunRow[]): string {
  return taskRunsMeasure(rows).text
}

// The run buckets' names as the fact carries them; the two Hungarian bucket names get a plain id.
const RUN_BUCKET_ID: Readonly<Record<string, string>> = { 'nyitott': 'open', 'lezárt, kimenet nélkül': 'closed_no_outcome' }

// ÜTEMEZŐ / Körök. The outcome and status names come from the DB (a free TEXT column): a name outside the page's
// closed list gives no fact at all, never a raw name in one (Samu 92468 #2, Dani 92470).
export function taskRunsMeasure(rows: TaskRunRow[]): Measured {
  if (rows.length === 0) return { text: 'nincs adat (üres ablak)', fact: { code: 'runs_empty' } }
  const buckets = new Map<string, number>()
  const add = (k: string) => buckets.set(k, (buckets.get(k) ?? 0) + 1)
  for (const r of rows) {
    if (r.status === 'fired' || r.status === 'fired_late') {
      if (r.completed_at === null) add('nyitott')
      else add(r.outcome ?? 'lezárt, kimenet nélkül')
    } else {
      add(r.status)
    }
  }
  const done = buckets.get('done') ?? 0
  buckets.delete('done')
  const lost = (buckets.get('lost') ?? 0) + (buckets.get('lost-giveup') ?? 0)
  buckets.delete('lost')
  buckets.delete('lost-giveup')
  const parts = [`lefutott ${done}`]
  const other: string[] = []
  const otherN: number[] = []
  for (const [k, n] of [...buckets.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
    parts.push(`${k} ${n}`)
    other.push(RUN_BUCKET_ID[k] ?? k)
    otherN.push(n)
  }
  parts.push(`elveszett ${lost}`)
  const text = parts.join(' · ')
  if (!other.every(k => (RUN_BUCKETS as readonly string[]).includes(k))) return { text }
  return { text, fact: { code: 'runs', params: { done, lost, other, other_n: otherN } } }
}

// Cache hit ratio over a fixed window (CMD920 open question 2: last 24 h):
// cache_read / (input + cache_read + cache_creation) of the assistant turns.
export function cacheHitRatio(lines: string[], sinceMs: number): number | null {
  let read = 0
  let total = 0
  for (const line of lines) {
    if (!line.includes('"usage"')) continue
    try {
      const e = JSON.parse(line)
      const ts = typeof e?.timestamp === 'string' ? Date.parse(e.timestamp) : NaN
      if (!Number.isFinite(ts) || ts < sinceMs) continue
      const u = e?.message?.usage
      if (!u || typeof u !== 'object') continue
      const inp = Number(u.input_tokens) || 0
      const cr = Number(u.cache_read_input_tokens) || 0
      const cc = Number(u.cache_creation_input_tokens) || 0
      read += cr
      total += inp + cr + cc
    } catch { /* malformed line */ }
  }
  return total > 0 ? read / total : null
}

// KERET / 5 órás and Heti: one window of one reading (OPSERVERTEXTEN1208 part 2: text and fact together).
function quotaWindowMeasure(w: QuotaWindow | null): Measured {
  if (!w) return { text: notMeasurable('nincs ilyen ablak a leolvasásban'), fact: { code: 'quota_window_missing' } }
  if (w.expired) return { text: notMeasurable('az ablak lejárt, azóta nincs új leolvasás'), fact: { code: 'quota_window_expired' } }
  const reset = w.resetsAt !== null ? ` · nullázódik ${formatDayClock(w.resetsAt * 1000)}` : ''
  const percent = Math.round(w.usedPercentage)
  return {
    text: `${percent}%${reset}`,
    fact: { code: 'quota', params: { percent, resets_at: w.resetsAt !== null ? Math.round(w.resetsAt * 1000) : null } },
  }
}

export function quotaMeasure(q: QuotaSnapshot): { fiveHour: Measured; sevenDay: Measured } {
  if (q.status === 'missing') {
    const reason = q.reason === 'no-file' ? 'no-file' : q.reason === 'no-rate-limits' ? 'no-rate-limits' : 'unreadable'
    const why = reason === 'no-file' ? 'nincs keret-leolvasás a store-ban'
      : reason === 'no-rate-limits' ? 'a leolvasásban nincs keret-adat (API kulcs?)'
        : 'a keret-fájl olvashatatlan'
    const m: Measured = { text: notMeasurable(why), fact: { code: 'quota_missing', params: { reason } } }
    return { fiveHour: m, sevenDay: m }
  }
  if (q.status === 'stale') {
    const age = Math.max(0, Math.floor(q.ageSec ?? 0))
    const m: Measured = { text: notMeasurable(`elavult leolvasás, ${formatDuration(age)}`), fact: { code: 'quota_stale', params: { age_s: age } } }
    return { fiveHour: m, sevenDay: m }
  }
  return { fiveHour: quotaWindowMeasure(q.fiveHour), sevenDay: quotaWindowMeasure(q.sevenDay) }
}

export function formatQuota(q: QuotaSnapshot): { fiveHour: string; sevenDay: string } {
  const m = quotaMeasure(q)
  return { fiveHour: m.fiveHour.text, sevenDay: m.sevenDay.text }
}

// KERET / Előfizetés: the reading never names the plan.
export function planMeasure(): Measured {
  return { text: notMeasurable('a keret-leolvasás nem hordozza a csomag nevét'), fact: { code: 'plan_unknown' } }
}

// ---- row measurements: the text and the fact from ONE input (OPSERVERTEXTEN1208 part 2, Samu 92411 #1) ----------
// Each takes what its collector read and returns both; the collectors below only read. A branch that returns no
// fact is listed in operator-health-coverage.test.ts: the operator page shows its own fixed line there.

// MARVEEN / Verzió. gitLine is `git log -1 --format=%h, %cs`, or null when git did not answer.
export function versionMeasure(version: string | undefined, gitLine: string | null): Measured {
  const text = `${version ?? '?'}${gitLine === null ? ' (commit nem mérhető: nincs git)' : ` (${gitLine})`}`
  if (gitLine === null) return { text, fact: { code: 'version', params: { version: version ?? '?', commit: null, date: null } } }
  const m = /^([0-9a-f]{7,12}), (\d{4}-\d{2}-\d{2})$/.exec(gitLine)
  if (!m) return { text }
  return { text, fact: { code: 'version', params: { version: version ?? '?', commit: m[1]!, date: m[2]! } } }
}

// MARVEEN / Fő session (since = tmux session_created, s) and Dashboard (the process uptime, s).
export function sessionMeasure(since: number | null, nowSec: number): Measured {
  if (since === null) return { text: notMeasurable('a tmux session nem található'), fact: { code: 'session_missing' } }
  return runningMeasure(nowSec - since)
}
export function runningMeasure(sec: number): Measured {
  const s = Math.max(0, Math.floor(sec))
  return { text: `fut, ${formatDuration(s)}`, fact: { code: 'running_for', params: { seconds: s } } }
}

// MARVEEN / Modell.
export function modelMeasure(measured: string | null, conf: { model: string; source: string; key: ModelSourceKey }): Measured {
  const differs = measured !== null && modelsDiffer(conf.model, measured)
  const m = measured ? `${measured} (mérve)` : notMeasurable('nincs assistant-sor a transzkriptben')
  return {
    text: `${m} · beállítva ${conf.model} (${conf.source})${differs ? ' · ELTÉR a beállítottól' : ''}`,
    fact: {
      code: 'model',
      params: {
        // A provider id outside the model shape (router, openrouter, ollama...) stays in the sentence only.
        measured: measured && MODEL_RE.test(measured) ? measured : null,
        measured_other: !!measured && !MODEL_RE.test(measured),
        configured: conf.model, source: conf.key, differs,
      },
    },
  }
}

// MARVEEN / Fallback.
// The stored chain may hold any non-empty string: the entries outside the model shape go out only as a count.
export function fallbackMeasure(cfg: { enabled: boolean; chain: string[] }): Measured {
  const text = `${cfg.enabled ? 'be' : 'ki'} · ${cfg.chain.join(' -> ')}`
  if (cfg.chain.length > FALLBACK_CHAIN_MAX) return { text }
  const chain = cfg.chain.filter(m => MODEL_RE.test(m))
  return { text, fact: { code: 'fallback', params: { enabled: cfg.enabled, chain, hidden: cfg.chain.length - chain.length } } }
}

// MARVEEN / Auth.
export type AuthMode = 'oauth_env' | 'api_key_env' | 'cli_login'
export function authMeasure(mode: AuthMode): Measured {
  const text = mode === 'oauth_env' ? 'OAuth token (env)'
    : mode === 'api_key_env' ? 'API kulcs (env)'
      : notMeasurable('nincs env-token; a CLI saját bejelentkezése')
  return { text, fact: { code: 'auth', params: { mode } } }
}

// MARVEEN / Kontextus.
export function contextMeasure(tokens: number | null, gate: { enabled: boolean; thresholdTokens: number }): Measured {
  const clear = gate.enabled ? `/clear küszöb ${formatTokens(gate.thresholdTokens)}` : '/clear gate kikapcsolva'
  return {
    text: `${tokens === null ? notMeasurable('nincs usage a transzkriptben') : formatTokens(tokens)} · ${clear}`,
    fact: { code: 'context', params: { tokens, gate: gate.enabled, threshold: gate.enabled ? gate.thresholdTokens : null } },
  }
}

// MARVEEN / Cache. hasTranscript false: no transcript file; ratio null: no usage in the window.
export function cacheMeasure(hasTranscript: boolean, ratio: number | null): Measured {
  if (!hasTranscript) return { text: notMeasurable('nincs transzkript'), fact: { code: 'cache_no_transcript' } }
  if (ratio === null) return { text: notMeasurable('nincs usage az utolsó 24 órában'), fact: { code: 'cache_no_usage' } }
  const percent = Math.round(ratio * 100)
  return { text: `${percent}% találat (24 óra)`, fact: { code: 'cache', params: { percent } } }
}

// ---- the live collectors ----------------------------------------------------

// Telegram plugin patch (scripts/patch-telegram-plugin.py, review on #1529):
// when it is missing, the plugin answers /status and /help itself, and that
// fallback must not be silent. Measured now, not only at channel start: the
// state file names the cache the last start patched and why a file failed;
// each cached version's server.ts is re-read for the marker, so a plugin
// version that arrived after the start shows up too.
export const PLUGIN_PATCH_MARKER = 'MARVEEN-PATCH(elsokor922-d4)'
// The independent patches, each with what the owner loses without it.
const PLUGIN_PATCHES = [
  { name: 'd4', marker: PLUGIN_PATCH_MARKER, label: '', fallback: 'a /status és a /help a plugin saját válasza' },
  { name: 'fwd', marker: 'MARVEEN-PATCH(elsokor922-fwd)', label: ' (továbbítás-jelölő)', fallback: 'egy továbbított parancs úgy fut, mint a begépelt' },
  { name: 'evid', marker: 'MARVEEN-PATCH(cmd920-evid)', label: ' (bejövő-napló)', fallback: 'az író parancsok (/model, /context clear, saját parancsok) nem futnak, nincs mihez ellenőrizni őket' },
  { name: 'quote', marker: 'MARVEEN-PATCH(quote1101)', label: ' (idézet-részlet)', fallback: 'egy idézett válasznál az idézett részlet nem jut el az ágenshez' },
  { name: 'silent', marker: 'MARVEEN-PATCH(tgsilent)', label: ' (hangtalan válasz)', fallback: 'minden válasz hanggal érkezik, a státuszüzenetek is' },
  { name: 'kbd', marker: 'MARVEEN-PATCH(c67f5f34-kbd)', label: ' (válaszgombok)', fallback: 'a kérdések gomb nélkül mennek ki, a válasz betűvel jön' },
  { name: 'pairtext', marker: 'MARVEEN-PATCH(pairtext)', label: ' (párosítás-szöveg)', fallback: 'a párosításnál a bot Claude Code-ot mond, a jóváhagyás viszont a dashboardon van' },
  { name: 'invitetext', marker: 'MARVEEN-PATCH(invitetext)', label: ' (meghívó-szöveg)', fallback: 'a meghívó link senkit nem enged be (a monitor csak a saját tokennel érkezőt hagyja jóvá), marad a dashboardos párosító kód' },
  { name: 'invis', marker: 'MARVEEN-PATCH(invis1024)', label: ' (láthatatlan karakterek)', fallback: 'a bejövő szövegben maradnak a láthatatlan karakterek, a modell látja őket' },
  { name: 'permapprovers', marker: 'MARVEEN-PATCH(permapprovers-1130)', label: ' (jóváhagyók)', fallback: 'minden párosított felhasználó megkapja és megválaszolhatja az engedélykéréseket' },
]
// Switchable (TELEGRAM_TOPICS_ENABLED): expected only when the last channel
// start ran with the switch on, which the state file records.
const TOPICS_PLUGIN_PATCH = { name: 'topics', marker: 'MARVEEN-PATCH(tgtopics)', label: ' (témák)', fallback: 'a válasz és a gépelés-jelzés nem a témába megy, hanem a témán kívülre' }
// Switchable the same way (TELEGRAM_REACTIONS_ENABLED).
const REACT_PLUGIN_PATCH = { name: 'react', marker: 'MARVEEN-PATCH(tgreact1119)', label: ' (reakciók)', fallback: 'a reakciók nem jutnak el az ügynökhöz' }
/** Every patch the row may name, for the test that pins the operator page's texts to these (OPSERVERTEXTEN1208). */
export const ALL_PLUGIN_PATCHES: ReadonlyArray<{ name: string; marker: string; label: string; fallback: string }> = [...PLUGIN_PATCHES, TOPICS_PLUGIN_PATCH, REACT_PLUGIN_PATCH]

export function telegramPluginPatchStatus(stateFile = join(STORE_DIR, 'telegram-plugin-patch.json')): string {
  return telegramPluginPatchMeasure(stateFile).text
}

// CSATORNA / Telegram plugin-patch. The fact names the missing patches only: the cache path, the versions'
// reasons and the patcher's recorded status stay in the /status sentence (free text).
export function telegramPluginPatchMeasure(stateFile = join(STORE_DIR, 'telegram-plugin-patch.json')): Measured {
  if (!existsSync(stateFile)) return { text: 'nincs adat (a csatorna-indítás még nem futtatta a patchert; nem Telegram csatorna?)', fact: { code: 'patch_no_state' } }
  const state = JSON.parse(readFileSync(stateFile, 'utf-8')) as {
    root?: string
    topics?: string
    reactions?: string
    files?: Array<{ version: string; status: string; patches?: Record<string, string> }>
  }
  if (!state.root) return { text: notMeasurable('az állapotfájlban nincs cache-útvonal'), fact: { code: 'patch_no_root' } }
  const base = join(state.root, 'claude-plugins-official', 'telegram')
  const versions = existsSync(base) ? readdirSync(base).filter(v => existsSync(join(base, v, 'server.ts'))).sort() : []
  if (versions.length === 0) return { text: `nincs Telegram plugin a cache-ben (${state.root})`, fact: { code: 'patch_no_plugin' } }
  const texts = new Map(versions.map(v => [v, readFileSync(join(base, v, 'server.ts'), 'utf-8')]))
  const lines: string[] = []
  const missingPatches: string[] = []
  const expected = [...PLUGIN_PATCHES, ...(state.topics === 'on' ? [TOPICS_PLUGIN_PATCH] : []),
    ...(state.reactions === 'on' ? [REACT_PLUGIN_PATCH] : [])]
  for (const p of expected) {
    const missing: string[] = []
    for (const v of versions) {
      if (texts.get(v)!.includes(p.marker)) continue
      const file = state.files?.find(f => f.version === v)
      const recorded = file ? (file.patches?.[p.name] ?? file.status) : undefined
      const why = !recorded ? 'új verzió, a következő csatorna-indításkor kerül rá'
        : recorded === 'patched' || recorded === 'already' ? 'a fájl az indítás óta cserélődött'
        : recorded
      missing.push(`${v} (${why})`)
    }
    if (missing.length) {
      lines.push(`HIÁNYZIK${p.label}: ${missing.join(', ')} · ${p.fallback}`)
      missingPatches.push(p.name)
    }
  }
  if (lines.length === 0) {
    const text = `rendben (${versions.join(', ')})`
    // A cache folder name that is not a version gives no fact (it would be free text in one).
    return versions.every(v => SEMVER_RE.test(v)) ? { text, fact: { code: 'patch_ok', params: { versions } } } : { text }
  }
  return { text: lines.join('; '), fact: { code: 'patch_missing', params: { patches: missingPatches } } }
}

// The channel a command came from (CommandContext.channel). Unknown = 'telegram': the CSATORNA block as before.
export type StatusChannel = 'telegram' | 'discord' | 'slack'

// Discord plugin overlay (scripts/patch-discord-plugin.py, DCEXT1111): the state the last channel start recorded,
// and each recorded server.ts re-read for the overlay's marker, so a plugin file replaced since then shows up.
export const DISCORD_OVERLAY_MARKER = 'MARVEEN-EXT'

export function discordPluginPatchStatus(stateFile = join(STORE_DIR, 'discord-plugin-patch.json')): string {
  if (!existsSync(stateFile)) return 'nincs adat (a csatorna-indítás még nem futtatta a patchert; nem Discord csatorna?)'
  const state = JSON.parse(readFileSync(stateFile, 'utf-8')) as {
    mode?: string
    slash_commands?: number | null
    files?: Array<{ version: string; path: string; status: string }>
  }
  if (state.mode === 'off') return 'kikapcsolva (DISCORD_PLUGIN_EXT=off): a hivatalos plugin fut'
  const files = state.files ?? []
  if (files.length === 0) return 'nincs Discord plugin a cache-ben'
  const missing: string[] = []
  for (const f of files) {
    let text = ''
    try { text = readFileSync(f.path, 'utf-8') } catch { missing.push(`${f.version} (a fájl nem olvasható)`); continue }
    if (text.includes(DISCORD_OVERLAY_MARKER)) continue
    const why = f.status === 'unknown' ? 'ismeretlen plugin-verzió, a hivatalos fut'
      : f.status === 'overlaid' || f.status === 'upgraded' || f.status === 'already' ? 'a fájl az indítás óta cserélődött'
      : f.status
    missing.push(`${f.version} (${why})`)
  }
  if (missing.length) return `HIÁNYZIK: ${missing.join(', ')} · a Marveen-kiegészítések (gazda-jóváhagyás, slash-parancsok, pótlás) nem futnak`
  const slash = typeof state.slash_commands === 'number' ? `slash-parancsok: ${state.slash_commands}` : 'slash-parancsok: nincs lista'
  return `rendben (${files.map(f => f.version).join(', ')}) · ${slash}`
}

// A Discord bot token starts with the bot's user id, base64-encoded: the bot is named without a network call.
export function discordBotIdFromToken(token: string): string | null {
  const first = token.split('.')[0] ?? ''
  const id = Buffer.from(first, 'base64').toString('utf-8')
  return /^[1-9][0-9]{16,19}$/.test(id) ? id : null
}

function discordToken(): string | null {
  const envPath = join(channelStateDir('discord'), '.env')
  if (!existsSync(envPath)) return null
  const m = readFileSync(envPath, 'utf-8').match(/^DISCORD_BOT_TOKEN=(.+)$/m)
  return m?.[1]?.trim() || null
}

// CSATORNA / Hiba-napló. mtimeMs null: no error log file.
export function errorLogMeasure(mtimeMs: number | null, now: number): Measured {
  if (mtimeMs === null) return { text: 'nincs hiba-napló fájl', fact: { code: 'error_log_none' } }
  if (now - mtimeMs < 24 * 3600_000) {
    return { text: `új bejegyzés, utolsó ${formatDayClock(mtimeMs)}`, fact: { code: 'error_log_new', params: { at: Math.round(mtimeMs) } } }
  }
  return { text: 'nincs új bejegyzés', fact: { code: 'error_log_quiet' } }
}

function errorLogRow(now: number): BlockSpec['rows'][number] {
  return {
    label: 'Hiba-napló (24 óra)', source: 'store/channels.error.log mtime',
    collect: () => {
      const f = join(STORE_DIR, 'channels.error.log')
      return errorLogMeasure(existsSync(f) ? statSync(f).mtimeMs : null, now)
    },
  }
}

// CSATORNA / Forgalom: the newest in and out conversation_log rows (s or ms, as the column holds them).
export function trafficMeasure(lastIn: number | null, lastOut: number | null): Measured {
  const at = (v: number | null) => v === null ? null : Math.round(msOf(v))
  const fmt = (v: number | null) => v === null ? 'nincs' : formatDayClock(msOf(v))
  return { text: `bejövő ${fmt(lastIn)} · kimenő ${fmt(lastOut)}`, fact: { code: 'traffic', params: { last_in: at(lastIn), last_out: at(lastOut) } } }
}

// SLACKCMD1211: the CSATORNA block for a command that came from the main bot's Slack DM: the Slack bot token, the Slack
// owner, the command switches and the Slack traffic, not the Telegram ones. No network call.
export function slackChannelBlock(now: number): BlockSpec {
  return {
    title: 'CSATORNA',
    rows: [
      {
        label: 'Párosítás', source: '.claude/channels/slack/.env + SLACK_OWNER_USER_ID',
        collect: () => `Slack-bot: ${mainBotToken() ? 'token megvan' : notMeasurable('nincs xoxb bot-token a fő Slack csatorna .env-jében')} · gazda: ${readSlackOwnerSetting() ?? notMeasurable('nincs SLACK_OWNER_USER_ID')}`,
      },
      {
        label: 'Chat-parancsok', source: `SLACK_OWNER_USER_ID + ${SLACK_COMMAND_WRITES_KEY}`,
        collect: () => !readSlackOwnerSetting()
          ? 'kikapcsolva: nincs SLACK_OWNER_USER_ID (a dashboardon állítható)'
          : `engedélyezve a gazdának, a fő bot DM-jében (!parancs) · író parancsok: ${readSlackCommandWritesSetting() ? `be (${SLACK_COMMAND_WRITES_KEY}=on, Slack-visszaolvasással)` : `ki (${SLACK_COMMAND_WRITES_KEY})`}`,
      },
      {
        label: 'Forgalom', source: 'conversation_log (Slack forrás és chatjei)',
        collect: () => {
          const db = getDb()
          const lastIn = (db.prepare(
            "SELECT MAX(created_at) AS last FROM conversation_log WHERE agent_id = ? AND direction = 'in' AND source = 'plugin:slack-channel:slack'",
          ).get(MAIN_AGENT_ID) as { last: number | null }).last
          const lastOut = (db.prepare(
            "SELECT MAX(created_at) AS last FROM conversation_log WHERE agent_id = ? AND direction = 'out' AND chat_id IN (SELECT chat_id FROM conversation_log WHERE agent_id = ? AND source = 'plugin:slack-channel:slack')",
          ).get(MAIN_AGENT_ID, MAIN_AGENT_ID) as { last: number | null }).last
          return trafficMeasure(lastIn, lastOut)
        },
      },
      errorLogRow(now),
    ],
  }
}

// The CSATORNA block for a command that came from Discord: the Discord bot, the Discord owner, the Discord traffic
// and the Discord plugin overlay, not the Telegram ones.
export function discordChannelBlock(now: number): BlockSpec {
  return {
    title: 'CSATORNA',
    rows: [
      {
        label: 'Párosítás', source: 'channels/discord/.env (a token eleje a bot azonosítója)',
        collect: () => {
          const token = discordToken()
          if (!token) return notMeasurable('nincs bot-token a Discord csatorna .env-jében')
          const id = discordBotIdFromToken(token)
          return `Discord-bot ${id ? `(id ${id})` : notMeasurable('a token nem a szokott alakú')} · gazda: ${readDiscordOwnerSetting() ?? notMeasurable('nincs DISCORD_OWNER_USER_ID')}`
        },
      },
      {
        label: 'Chat-parancsok', source: 'DISCORD_OWNER_USER_ID',
        collect: () => readDiscordOwnerSetting()
          ? 'engedélyezve a gazdának, a bot DM-jében (Discordról csak az olvasó parancsok)'
          : 'kikapcsolva: nincs DISCORD_OWNER_USER_ID (a dashboardon állítható)',
      },
      {
        label: 'Forgalom', source: 'conversation_log (Discord forrás és chatjei)',
        collect: () => {
          const db = getDb()
          const lastIn = (db.prepare(
            "SELECT MAX(created_at) AS last FROM conversation_log WHERE agent_id = ? AND direction = 'in' AND source = 'plugin:discord:discord'",
          ).get(MAIN_AGENT_ID) as { last: number | null }).last
          const lastOut = (db.prepare(
            "SELECT MAX(created_at) AS last FROM conversation_log WHERE agent_id = ? AND direction = 'out' AND chat_id IN (SELECT chat_id FROM conversation_log WHERE agent_id = ? AND source = 'plugin:discord:discord')",
          ).get(MAIN_AGENT_ID, MAIN_AGENT_ID) as { last: number | null }).last
          return trafficMeasure(lastIn, lastOut)
        },
      },
      {
        label: 'Discord plugin-patch', source: 'store/discord-plugin-patch.json, server.ts jelölő',
        collect: () => discordPluginPatchStatus(),
      },
      errorLogRow(now),
    ],
  }
}

function newestTranscript(): string | null {
  const dir = projectsDirFor(PROJECT_ROOT, configDirFor(MAIN_AGENT_ID))
  if (!existsSync(dir)) return null
  const files = readdirSync(dir)
    .filter(f => f.endsWith('.jsonl'))
    .map(f => ({ f, m: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m)
  return files.length ? join(dir, files[0].f) : null
}

export type ModelSourceKey = 'env' | 'settings' | 'default'
export function configuredModelWithSource(): { model: string; source: string; key: ModelSourceKey } {
  const model = readConfiguredMainModel(PROJECT_ROOT)
  const env = readEnvFile(['MAIN_AGENT_MODEL']).MAIN_AGENT_MODEL?.trim()
  if (env) return { model, source: '.env MAIN_AGENT_MODEL', key: 'env' }
  try {
    const parsed = JSON.parse(readFileSync(join(PROJECT_ROOT, '.claude', 'settings.json'), 'utf-8'))
    if (typeof parsed?.model === 'string' && parsed.model.trim()) return { model, source: '.claude/settings.json', key: 'settings' }
  } catch { /* fall through */ }
  return { model, source: 'szállított alapérték', key: 'default' }
}

function dirSizeBytes(dir: string, budget = { entries: 50_000 }): number {
  let total = 0
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (--budget.entries < 0) throw new Error('túl sok fájl a méréshez')
    const p = join(dir, ent.name)
    if (ent.isDirectory()) total += dirSizeBytes(p, budget)
    else if (ent.isFile()) total += statSync(p).size
  }
  return total
}

function mb(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  return `${Math.round(bytes / 1024 ** 2)} MB`
}

// RENDSZER / Claude Code: the first line of `claude --version`. Only a version-shaped answer gives a fact.
export function claudeVersionMeasure(line: string): Measured {
  const m = /^(\S+)(?: \(Claude Code\))?$/.exec(line)
  return m && SEMVER_RE.test(m[1]!) ? { text: line, fact: { code: 'claude_version', params: { version: m[1]! } } } : { text: line }
}

// RENDSZER / Tárhely. store is the store folder's size, or the reason it could not be summed: that reason stays in
// the /status sentence; the operator gets null (Dani 92470: the dirSizeBytes error can carry the store path).
export function storageMeasure(dbMb: number | null, store: { bytes: number } | { error: string }, freeBytes: number): Measured {
  const storeText = 'bytes' in store ? mb(store.bytes) : notMeasurable(store.error)
  return {
    text: `DB ${dbMb === null ? notMeasurable('stat hiba') : `${dbMb} MB`} · store ${storeText} · szabad ${mb(freeBytes)}`,
    fact: { code: 'storage', params: { db_mb: dbMb, store_bytes: 'bytes' in store ? store.bytes : null, free_bytes: freeBytes } },
  }
}

function msOf(v: number): number {
  return v > 1e12 ? v : v * 1000
}

export function liveBlockSpecs(now = Date.now(), channel: StatusChannel = 'telegram'): BlockSpec[] {
  return [
    {
      title: 'MARVEEN',
      rows: [
        {
          label: 'Verzió', source: 'package.json, git log -1',
          collect: async () => {
            const pkg = JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf-8')) as { version?: string }
            let gitLine: string | null
            try {
              const { stdout } = await execFileAsync('git', ['-C', PROJECT_ROOT, 'log', '-1', '--format=%h, %cs'], { timeout: 5_000 })
              gitLine = stdout.trim()
            } catch {
              gitLine = null
            }
            return versionMeasure(pkg.version, gitLine)
          },
        },
        {
          label: 'Fő session', source: 'tmux #{session_created}',
          collect: () => sessionMeasure(getAgentRunningSince(MAIN_AGENT_ID, MAIN_CHANNELS_SESSION), Math.floor(now / 1000)),
        },
        {
          label: 'Dashboard', source: 'process.uptime()',
          collect: () => runningMeasure(process.uptime()),
        },
        {
          label: 'Modell', source: 'transzkript (mérve), konfig-lánc (beállítva)',
          collect: () => modelMeasure(
            readActiveModelFromProjectDir(PROJECT_ROOT, undefined, configDirFor(MAIN_AGENT_ID)) || null,
            configuredModelWithSource(),
          ),
        },
        {
          label: 'Fallback', source: 'store/model-fallback.json',
          collect: () => fallbackMeasure(readModelFallbackConfig()),
        },
        {
          label: 'Auth', source: 'env',
          collect: () => {
            const env = readEnvFile(['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'])
            if (process.env.CLAUDE_CODE_OAUTH_TOKEN || env.CLAUDE_CODE_OAUTH_TOKEN) return authMeasure('oauth_env')
            if (process.env.ANTHROPIC_API_KEY || env.ANTHROPIC_API_KEY) return authMeasure('api_key_env')
            return authMeasure('cli_login')
          },
        },
        {
          label: 'Kontextus', source: 'transzkript usage, store/context-restart-gate.json',
          collect: () => contextMeasure(
            readContextTokensFromProjectDir(PROJECT_ROOT, configDirFor(MAIN_AGENT_ID)),
            readGateConfig(MAIN_AGENT_ID),
          ),
        },
        {
          label: 'Cache', source: 'transzkript usage, utolsó 24 óra',
          collect: () => {
            const file = newestTranscript()
            if (!file) return cacheMeasure(false, null)
            return cacheMeasure(true, cacheHitRatio(readFileSync(file, 'utf-8').split('\n'), now - 24 * 3600_000))
          },
        },
      ],
    },
    {
      title: 'KERET',
      hideIfAllUnmeasurable: true,
      rows: (() => {
        const read = () => readQuotaSnapshot(
          join(STORE_DIR, '.claude-rate-limits.json'),
          Math.floor(now / 1000),
          Number(process.env.QUOTA_MAX_AGE_SEC) || DEFAULT_MAX_AGE_SEC,
        )
        return [
          { label: '5 órás', source: 'store/.claude-rate-limits.json', collect: () => quotaMeasure(read()).fiveHour },
          { label: 'Heti', source: 'store/.claude-rate-limits.json', collect: () => quotaMeasure(read()).sevenDay },
          { label: 'Előfizetés', source: '-', collect: () => planMeasure() },
        ]
      })(),
    },
    {
      title: 'ÜTEMEZŐ (24 óra)',
      rows: [
        {
          label: 'Körök', source: 'task_runs, kimenet szerint',
          collect: () => {
            const rows = getDb().prepare(
              'SELECT status, outcome, completed_at FROM task_runs WHERE ts >= ?',
            ).all(now - 24 * 3600_000) as TaskRunRow[]
            return taskRunsMeasure(rows)
          },
        },
        {
          label: 'Következő', source: 'scheduled-tasks cron',
          collect: () => {
            let best: { name: string; at: number } | null = null
            for (const t of listScheduledTasks()) {
              if (!t.enabled) continue
              try {
                const at = computeNextRun(t.schedule) * 1000
                if (!best || at < best.at) best = { name: t.name, at }
              } catch { /* invalid cron: /jobs shows it */ }
            }
            return best ? `${best.name} ${formatDayClock(best.at)}` : 'nincs engedélyezett feladat'
          },
        },
      ],
    },
    channel === 'discord' ? discordChannelBlock(now) : channel === 'slack' ? slackChannelBlock(now) : {
      title: 'CSATORNA',
      rows: [
        {
          // The plugin's own /status used to answer "Paired as ..."; the D-4
          // patch takes that handler out, so the pairing has to be measured
          // here or it disappears from the chat entirely (owner, 2026-09-23).
          label: 'Párosítás', source: 'channels/telegram/.env + getMe cache',
          collect: () => {
            const cfg = readMarveenTelegramConfig()
            if (!cfg.hasTelegram) return notMeasurable('nincs bot-token a csatorna .env-jében')
            const chat = resolveOwnerChatId()
            // The cache may or may not carry the leading @ -- normalise, never double it.
            const bot = cfg.botUsername ? `@${cfg.botUsername.replace(/^@+/, '')}` : notMeasurable('a bot neve még nincs lekérdezve')
            return `${bot} · tulajdonos chat: ${chat ?? notMeasurable('nincs ALLOWED_CHAT_ID')}`
          },
        },
        {
          // OWNERAUTHGUESS1106 (Samu 71849): the owner works from the dashboard, so a switched-off command gate is
          // shown here, with where to set the owner.
          label: 'Chat-parancsok', source: 'TELEGRAM_OWNER_USER_ID + ALLOWED_CHAT_ID + channels/telegram/access.json',
          collect: () => {
            const identity = resolveOwnerIdentity()
            return ownerUnsetNotice(identity) ?? (identity.chatId ? 'engedélyezve (a gazda azonosítva)' : notMeasurable('nincs párosított gazda'))
          },
        },
        {
          label: 'Forgalom', source: 'conversation_log',
          collect: () => {
            const q = getDb().prepare(
              'SELECT direction, MAX(created_at) AS last FROM conversation_log WHERE agent_id = ? GROUP BY direction',
            ).all(MAIN_AGENT_ID) as Array<{ direction: string; last: number | null }>
            const get = (d: string) => q.find(r => r.direction === d)?.last ?? null
            return trafficMeasure(get('in'), get('out'))
          },
        },
        {
          label: 'Telegram plugin-patch', source: 'store/telegram-plugin-patch.json, server.ts jelölő',
          collect: () => telegramPluginPatchMeasure(),
        },
        errorLogRow(now),
      ],
    },
    {
      title: 'RENDSZER',
      rows: [
        {
          label: 'Claude Code', source: 'claude --version',
          collect: async () => {
            const { stdout } = await execFileAsync(resolveFromPath('claude'), ['--version'], { timeout: 10_000 })
            return claudeVersionMeasure(stdout.trim().split('\n')[0] ?? '')
          },
        },
        {
          label: 'Tárhely', source: 'stat, statfs',
          collect: () => {
            const fs = statfsSync(STORE_DIR)
            let store: { bytes: number } | { error: string }
            try { store = { bytes: dirSizeBytes(STORE_DIR) } } catch (err) { store = { error: err instanceof Error ? err.message : String(err) } }
            return storageMeasure(getDbFileSizeMb(), store, Number(fs.bavail) * Number(fs.bsize))
          },
        },
      ],
    },
  ]
}

const CACHE_MS = 60_000
// One cache per channel: a Discord /status must not get the Telegram block cached a minute ago, or the other way.
const cache = new Map<StatusChannel, { at: number; value: SystemStatus }>()

export async function getSystemStatus(opts: { now?: number; specs?: BlockSpec[]; noCache?: boolean; channel?: StatusChannel } = {}): Promise<SystemStatus> {
  const now = opts.now ?? Date.now()
  const channel = opts.channel ?? 'telegram'
  const hit = cache.get(channel)
  if (!opts.noCache && !opts.specs && hit && now - hit.at < CACHE_MS) return hit.value
  const value = await runCollectors(opts.specs ?? liveBlockSpecs(now, channel), now)
  if (!opts.specs) cache.set(channel, { at: now, value })
  return value
}

export function _resetSystemStatusCacheForTest(): void {
  cache.clear()
}
