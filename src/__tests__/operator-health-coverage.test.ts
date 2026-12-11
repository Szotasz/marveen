// OPSERVERTEXTEN1208 part 2 (Samu 92411 #1, 92473; Dani 92470): each operator health row gives its text and its
// fact from ONE input, the fact passes the schema, and the shipped page writes it. Where the Hungarian page line
// can be the server's own sentence, it must be exactly that. A branch that gives no fact is listed here by name:
// the page shows its fixed line there, and the list makes that count visible instead of letting it grow silently.
import { describe, it, expect } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'

import {
  versionMeasure, sessionMeasure, runningMeasure, modelMeasure, fallbackMeasure, authMeasure, contextMeasure, cacheMeasure,
  quotaMeasure, planMeasure, taskRunsMeasure, trafficMeasure, telegramPluginPatchMeasure, errorLogMeasure, ALL_PLUGIN_PATCHES,
  claudeVersionMeasure, storageMeasure, getSystemStatus, liveBlockSpecs,
  type Measured,
} from '../web/system-status.js'
import { projectSystemStatus, OPERATOR_HEALTH_ROWS } from '../web/routes/operator.js'
import { initDatabase } from '../db.js'
import { operatorFact, HEALTH_FACT_SCHEMA, RUN_BUCKETS, PLUGIN_PATCH_NAMES } from '../web/operator-health-facts.js'
import type { HealthFact } from '../web/system-status.js'

// ---- the shipped page's factText(), with the shipped language files ----------------------------------------------
const LANG: Record<string, Record<string, string>> = (() => {
  const ctx: { window: { _i18n?: Record<string, Record<string, string>> } } = { window: {} }
  for (const l of ['hu', 'en']) vm.runInNewContext(readFileSync(new URL(`../../web/lang/${l}.js`, import.meta.url), 'utf-8'), ctx)
  return ctx.window._i18n!
})()
const OP = readFileSync(new URL('../../web/operator.js', import.meta.url), 'utf-8')
const slice = (from: string, to: string) => {
  const a = OP.indexOf(from)
  const b = OP.indexOf(to, a)
  if (a < 0 || b < 0) throw new Error(`not found: ${from}`)
  return OP.slice(a, b)
}
const tFor = (lang: 'hu' | 'en') => (k: string, p: Record<string, unknown> = {}) =>
  String(LANG[lang]![k] ?? LANG.en![k] ?? k).replace(/\{(\w+)\}/g, (_: string, x: string) => (p[x] != null ? String(p[x]) : `{${x}}`))
const pageFactText = (lang: 'hu' | 'en') => new Function('t', 'document', `${slice('  function fmtSpan(seconds) {', '  function kv(target, pairs)')}
${slice('  // OPSERVERTEXTEN1208 part 2: a row', '  function renderHealth(health) {')}
return factText`)(tFor(lang), { documentElement: { lang } }) as (f: unknown) => string | null
const PAGE = { hu: pageFactText('hu'), en: pageFactText('en') }
/** What the operator page shows for a measurement: through the server's schema, then the page. */
const shown = (lang: 'hu' | 'en', m: Measured) => PAGE[lang](JSON.parse(JSON.stringify(operatorFact(m.fact) ?? null)))
const HUNGARIAN = /[áéíóöőúüű]/i

/** hu: 'same' = exactly the /status sentence; a RegExp where the page writes a local time the server formats in APP_TZ. */
type Case = { row: string; name: string; m: Measured; hu: 'same' | string | RegExp }
const CASES: Case[] = []
/** Branches that give no operator fact, on purpose: the page shows its fixed line. Keep this list honest and short. */
// layer: 'measure' = the row's own *Measure() gives no fact; 'schema' = it gives one and operatorFact() drops it.
const NO_FACT: Array<{ row: string; name: string; m: Measured; layer?: 'schema' }> = []

// ---- MARVEEN -----------------------------------------------------------------------------------------------------
CASES.push(
  { row: 'version', name: 'package version and git commit', m: versionMeasure('1.47.0', 'a1b2c3d, 2026-12-08'), hu: 'same' },
  { row: 'version', name: 'no git', m: versionMeasure('1.47.0', null), hu: 'same' },
  { row: 'main_session', name: 'tmux session found', m: sessionMeasure(1_000_000 - 720, 1_000_000), hu: 'fut, 12 perc' },
  { row: 'main_session', name: 'tmux session missing', m: sessionMeasure(null, 1_000_000), hu: 'same' },
  { row: 'dashboard', name: 'uptime', m: runningMeasure(90_061.7), hu: 'fut, 1 nap 1 óra 1 perc' },
  { row: 'model', name: 'measured, same as configured (env)', m: modelMeasure('claude-opus-5-5', { model: 'claude-opus-5-5', source: '.env MAIN_AGENT_MODEL', key: 'env' }), hu: 'same' },
  { row: 'model', name: 'measured, differs (settings)', m: modelMeasure('claude-sonnet-5-5', { model: 'claude-opus-5-5[1m]', source: '.claude/settings.json', key: 'settings' }), hu: 'same' },
  { row: 'model', name: 'not measured (default)', m: modelMeasure(null, { model: 'claude-opus-5-5', source: 'szállított alapérték', key: 'default' }), hu: 'same' },
  { row: 'fallback', name: 'on, a chain', m: fallbackMeasure({ enabled: true, chain: ['claude-opus-5-5', 'claude-sonnet-5-5'] }), hu: 'same' },
  { row: 'fallback', name: 'off', m: fallbackMeasure({ enabled: false, chain: ['claude-opus-5-5'] }), hu: 'same' },
  // Dani 92524 (C): a provider id outside the model shape goes out as a flag or a count, never as text.
  { row: 'model', name: 'a router id the shape does not take', m: modelMeasure('openai/gpt-5.1:free', { model: 'claude-sonnet-5-5', source: '.env MAIN_AGENT_MODEL', key: 'env' }),
    hu: 'a szolgáltató saját modellje (mérve; az azonosító ebben a nézetben nem látszik) · beállítva claude-sonnet-5-5 (.env MAIN_AGENT_MODEL) · ELTÉR a beállítottól' },
  { row: 'model', name: 'the router\'s dotted Claude id', m: modelMeasure('claude-sonnet-5.5', { model: 'claude-sonnet-5-5', source: '.env MAIN_AGENT_MODEL', key: 'env' }), hu: 'same' },
  { row: 'fallback', name: 'chain entries the shape does not take', m: fallbackMeasure({ enabled: true, chain: ['claude-opus-5-5', 'MiniMax-M2', 'qwen3:8b'] }),
    hu: 'be · claude-opus-5-5 + 2 további, ebben a nézetben nem látszó' },
  { row: 'fallback', name: 'no entry in the shape', m: fallbackMeasure({ enabled: false, chain: ['Kimi/K2', 'srv1.example.com/x'] }),
    hu: 'ki · + 2 további, ebben a nézetben nem látszó' },
  { row: 'auth', name: 'OAuth env', m: authMeasure('oauth_env'), hu: 'same' },
  { row: 'auth', name: 'API key env', m: authMeasure('api_key_env'), hu: 'same' },
  { row: 'auth', name: 'CLI login', m: authMeasure('cli_login'), hu: 'same' },
  { row: 'context', name: 'tokens, gate on', m: contextMeasure(123_456, { enabled: true, thresholdTokens: 150_000 }), hu: 'same' },
  { row: 'context', name: 'no usage, gate off', m: contextMeasure(null, { enabled: false, thresholdTokens: 150_000 }), hu: 'same' },
  { row: 'context', name: 'over a million', m: contextMeasure(1_234_567, { enabled: true, thresholdTokens: 900 }), hu: 'same' },
  { row: 'cache', name: 'hit ratio', m: cacheMeasure(true, 0.876), hu: 'same' },
  { row: 'cache', name: 'no transcript', m: cacheMeasure(false, null), hu: 'same' },
  { row: 'cache', name: 'no usage in 24 h', m: cacheMeasure(true, null), hu: 'same' },
)
NO_FACT.push(
  { row: 'version', name: 'git answered in another shape', m: versionMeasure('1.47.0', 'fatal: not a git repository') },
  { row: 'version', name: 'package.json without a version', m: versionMeasure(undefined, 'a1b2c3d, 2026-12-08'), layer: 'schema' },
  { row: 'fallback', name: 'a chain longer than the bound', m: fallbackMeasure({ enabled: true, chain: Array.from({ length: 21 }, (_, i) => `claude-m-${i}`) }) },
  { row: 'model', name: 'a configured id outside the model shape', m: modelMeasure(null, { model: 'Custom/Model', source: '.env MAIN_AGENT_MODEL', key: 'env' }), layer: 'schema' },
)

// ---- KERET -------------------------------------------------------------------------------------------------------
const window = (usedPercentage: number, resetsAt: number | null, expired = false) => ({ usedPercentage, resetsAt, expired })
const snap = (o: Partial<Parameters<typeof quotaMeasure>[0]>) => ({ status: 'ok', ageSec: 10, maxAgeSec: 3600, fiveHour: null, sevenDay: null, ...o }) as Parameters<typeof quotaMeasure>[0]
CASES.push(
  { row: 'five_hour', name: 'a fresh window without a reset time', m: quotaMeasure(snap({ fiveHour: window(41.6, null) })).fiveHour, hu: 'same' },
  { row: 'weekly', name: 'no such window in the reading', m: quotaMeasure(snap({ fiveHour: window(1, null) })).sevenDay, hu: 'same' },
  { row: 'weekly', name: 'an expired window', m: quotaMeasure(snap({ sevenDay: window(80, 1_700_000_000, true) })).sevenDay, hu: 'same' },
  { row: 'five_hour', name: 'no reading file', m: quotaMeasure(snap({ status: 'missing', reason: 'no-file', ageSec: null })).fiveHour, hu: 'same' },
  { row: 'five_hour', name: 'no rate limits (API key)', m: quotaMeasure(snap({ status: 'missing', reason: 'no-rate-limits' })).fiveHour, hu: 'same' },
  { row: 'weekly', name: 'unreadable', m: quotaMeasure(snap({ status: 'missing', reason: 'unreadable' })).sevenDay, hu: 'same' },
  { row: 'weekly', name: 'no source (shown as unreadable, as /status does)', m: quotaMeasure(snap({ status: 'missing', reason: 'no-source' })).sevenDay, hu: 'same' },
  { row: 'five_hour', name: 'a stale reading', m: quotaMeasure(snap({ status: 'stale', ageSec: 7_260 })).fiveHour, hu: 'nem mérhető (elavult leolvasás, 2 óra 1 perc)' },
  { row: 'subscription', name: 'the plan is never in the reading', m: planMeasure(), hu: 'same' },
  { row: 'five_hour', name: 'a window with a reset time', m: quotaMeasure(snap({ fiveHour: window(41.6, 1_765_000_000) })).fiveHour, hu: /^42% · nullázódik \S/ },
)

describe('KERET: a window with a reset time', () => {
  it('the fact carries the reset as ms, the page writes it as a local time', () => {
    const m = quotaMeasure(snap({ fiveHour: window(41.6, 1_765_000_000) })).fiveHour
    expect(m.text).toMatch(/^42% · nullázódik /)
    expect(operatorFact(m.fact)).toEqual({ code: 'quota', params: { percent: 42, resets_at: 1_765_000_000_000 } })
    expect(shown('hu', m)).toMatch(/^42% · nullázódik \S/)
    expect(shown('en', m)).toMatch(/^42% · resets \S/)
  })
})

// ---- ÜTEMEZŐ ------------------------------------------------------------------------------------------------------
type Run = Parameters<typeof taskRunsMeasure>[0][number]
const fired = (outcome: string | null, completed = true): Run => ({ status: 'fired', outcome, completed_at: completed ? 1 : null }) as Run
const marker = (status: string): Run => ({ status, outcome: null, completed_at: 1 }) as Run
CASES.push(
  { row: 'runs', name: 'an empty window', m: taskRunsMeasure([]), hu: 'same' },
  { row: 'runs', name: 'done and lost only', m: taskRunsMeasure([fired('done'), fired('done'), fired('lost'), marker('lost-giveup')]), hu: 'same' },
  { row: 'runs', name: 'every known bucket, the Hungarian ones included', m: taskRunsMeasure([
    fired('done'), fired(null, false), fired(null), fired('abandoned'), fired('interrupted'), fired('unauth'), fired('failed'),
    fired('done-unverified'), marker('skipped'), marker('skipped-precheck'), marker('missed'), marker('error'), marker('error'),
  ]), hu: 'same' },
)
NO_FACT.push(
  { row: 'runs', name: 'an outcome the page does not know (the column is free text)', m: taskRunsMeasure([fired('done'), fired('brand-new-outcome')]) },
  { row: 'runs', name: 'a status the page does not know', m: taskRunsMeasure([marker('deferred')]) },
)

describe('ÜTEMEZŐ: the bucket list', () => {
  it('every bucket the fact may name has a page text in both languages', () => {
    for (const b of RUN_BUCKETS) {
      for (const lang of ['hu', 'en'] as const) {
        expect(PAGE[lang]({ code: 'runs', params: { done: 0, lost: 0, other: [b], other_n: [1] } }), `${lang} ${b}`).toBeTruthy()
      }
    }
  })
  it('a fact with an unknown name never reaches the operator, so no raw name can be shown', () => {
    const m = taskRunsMeasure([fired('brand-new-outcome')])
    expect(m.text).toContain('brand-new-outcome 1')
    expect(m.fact).toBeUndefined()
  })
})

// ---- CSATORNA -----------------------------------------------------------------------------------------------------
/** A patcher state file and a plugin cache: each version's server.ts holds the markers given. */
function patchState(state: Record<string, unknown> | null, versions: Record<string, string[]> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'opv-patch-'))
  const root = join(dir, 'cache')
  for (const [v, markers] of Object.entries(versions)) {
    mkdirSync(join(root, 'claude-plugins-official', 'telegram', v), { recursive: true })
    writeFileSync(join(root, 'claude-plugins-official', 'telegram', v, 'server.ts'), markers.join('\n'))
  }
  const file = join(dir, 'telegram-plugin-patch.json')
  if (state) writeFileSync(file, JSON.stringify({ root, ...state }))
  return file
}
const BASE_MARKERS = ALL_PLUGIN_PATCHES.filter(p => p.name !== 'topics' && p.name !== 'react').map(p => p.marker)
const patchMarker = (name: string) => ALL_PLUGIN_PATCHES.find(p => p.name === name)!.marker
CASES.push(
  { row: 'traffic', name: 'no traffic either way', m: trafficMeasure(null, null), hu: 'same' },
  { row: 'telegram_patch', name: 'the patcher never ran', m: telegramPluginPatchMeasure(patchState(null)), hu: 'same' },
  { row: 'telegram_patch', name: 'no cache path in the state', m: telegramPluginPatchMeasure(patchState({ root: '' })), hu: 'same' },
  { row: 'telegram_patch', name: 'no plugin in the cache (the path stays out)', m: telegramPluginPatchMeasure(patchState({})), hu: 'nincs Telegram plugin a cache-ben' },
  { row: 'telegram_patch', name: 'every patch on two versions', m: telegramPluginPatchMeasure(patchState({}, { '0.0.5': BASE_MARKERS, '0.0.6': BASE_MARKERS })), hu: 'same' },
  { row: 'telegram_patch', name: 'two patches missing, the switched topics too',
    m: telegramPluginPatchMeasure(patchState({ topics: 'on', files: [{ version: '0.0.6', status: 'patched' }] },
      { '0.0.6': BASE_MARKERS.filter(x => x !== patchMarker('fwd') && x !== patchMarker('kbd')) })),
    hu: 'HIÁNYZIK (továbbítás-jelölő): egy továbbított parancs úgy fut, mint a begépelt; HIÁNYZIK (válaszgombok): a kérdések gomb nélkül mennek ki, a válasz betűvel jön; HIÁNYZIK (témák): a válasz és a gépelés-jelzés nem a témába megy, hanem a témán kívülre' },
  { row: 'error_log', name: 'no error log file', m: errorLogMeasure(null, 1_765_000_000_000), hu: 'same' },
  { row: 'error_log', name: 'a new entry in 24 h', m: errorLogMeasure(1_765_000_000_000 - 3_600_000, 1_765_000_000_000), hu: /^új bejegyzés, utolsó \S/ },
  { row: 'traffic', name: 'both ways, s and ms columns', m: trafficMeasure(1_765_000_000, 1_765_000_123_456), hu: /^bejövő \S.* · kimenő \S/ },
  { row: 'error_log', name: 'nothing new in 24 h', m: errorLogMeasure(1_765_000_000_000 - 25 * 3600_000, 1_765_000_000_000), hu: 'same' },
)
NO_FACT.push(
  { row: 'telegram_patch', name: 'a cache folder that is not a version', m: telegramPluginPatchMeasure(patchState({}, { 'latest': BASE_MARKERS })) },
)

describe('CSATORNA: times and free text', () => {
  it('traffic carries ms; the page writes local times, "nincs" where none', () => {
    const m = trafficMeasure(1_765_000_000, 1_765_000_123_456)
    expect(operatorFact(m.fact)).toEqual({ code: 'traffic', params: { last_in: 1_765_000_000_000, last_out: 1_765_000_123_456 } })
    expect(shown('hu', m)).toMatch(/^bejövő \S.* · kimenő \S/)
    expect(shown('hu', trafficMeasure(1_765_000_000, null))).toMatch(/ · kimenő nincs$/)
    expect(shown('en', trafficMeasure(null, null))).toBe('incoming none · outgoing none')
  })
  it('a new error log entry carries its time in ms', () => {
    const now = 1_765_000_000_000
    const m = errorLogMeasure(now - 3_600_000.4, now)
    expect(m.text).toMatch(/^új bejegyzés, utolsó /)
    expect(operatorFact(m.fact)).toEqual({ code: 'error_log_new', params: { at: now - 3_600_000 } })
    expect(shown('hu', m)).toMatch(/^új bejegyzés, utolsó \S/)
  })
  it('the cache path and the recorded reasons never reach the operator', () => {
    const file = patchState({ files: [{ version: '0.0.6', status: 'failed: /home/owner-name/x' }] }, { '0.0.6': [] })
    const m = telegramPluginPatchMeasure(file)
    expect(m.text).toContain('owner-name')
    const out = JSON.stringify(operatorFact(m.fact))
    expect(out).not.toContain('owner-name')
    expect(out).not.toContain(tmpdir())
    expect(JSON.stringify(operatorFact(telegramPluginPatchMeasure(patchState({})).fact))).not.toContain(tmpdir())
  })
  it('the page\'s patch names and effects are the server\'s list; the Hungarian effect is the server\'s own words', () => {
    expect(ALL_PLUGIN_PATCHES.map(p => p.name)).toEqual([...PLUGIN_PATCH_NAMES])
    for (const p of ALL_PLUGIN_PATCHES) {
      expect(LANG.hu![`operator.health.value.patch_effect.${p.name}`], p.name).toBe(p.fallback)
      expect(LANG.en![`operator.health.value.patch_effect.${p.name}`], p.name).toBeTruthy()
      expect(LANG.hu![`operator.health.value.patch_name.${p.name}`], p.name).toBeTruthy()
      expect(LANG.en![`operator.health.value.patch_name.${p.name}`], p.name).toBeTruthy()
    }
  })
})

// ---- RENDSZER -----------------------------------------------------------------------------------------------------
const SENTINEL = 'ENOENT: /home/owner-name/store/x'
CASES.push(
  { row: 'claude_code', name: 'the usual --version line', m: claudeVersionMeasure('2.1.3 (Claude Code)'), hu: 'same' },
  { row: 'claude_code', name: 'a bare version', m: claudeVersionMeasure('2.1.3'), hu: '2.1.3 (Claude Code)' },
  { row: 'storage', name: 'all measured, MB and GB', m: storageMeasure(12.3, { bytes: 734_003_200 }, 53_687_091_200), hu: 'same' },
  { row: 'storage', name: 'no DB stat', m: storageMeasure(null, { bytes: 1_048_576 }, 1_073_741_824), hu: 'same' },
  { row: 'storage', name: 'the store could not be summed', m: storageMeasure(1, { error: SENTINEL }, 1_073_741_824),
    hu: 'DB 1 MB · store nem mérhető (a részlet a szerver /status kimenetében) · szabad 1.0 GB' },
)
NO_FACT.push(
  { row: 'claude_code', name: 'an answer that is not a version', m: claudeVersionMeasure('command not found: claude') },
  { row: 'claude_code', name: 'a host name in the version place', m: claudeVersionMeasure('srv1.example.com (Claude Code)') },
)

describe('RENDSZER: the store error stays in /status', () => {
  it('the dirSizeBytes reason is in the sentence, never in the operator fact', () => {
    const m = storageMeasure(1, { error: SENTINEL }, 1)
    expect(m.text).toContain(SENTINEL)
    expect(JSON.stringify(operatorFact(m.fact))).not.toContain('owner-name')
  })
})

describe('every row: text and fact from one input; the page writes the fact', () => {
  for (const c of CASES) {
    it(`${c.row}: ${c.name}`, () => {
      const f = operatorFact(c.m.fact)
      expect(f, 'the fact passes the schema').toBeDefined()
      if (c.hu instanceof RegExp) expect(shown('hu', c.m)).toMatch(c.hu)
      else expect(shown('hu', c.m)).toBe(c.hu === 'same' ? c.m.text : c.hu)
      const en = shown('en', c.m)
      expect(en).toBeTruthy()
      expect(en).not.toMatch(HUNGARIAN)
    })
  }
})

describe('MARVEEN: a provider id never goes out as text (Dani 92524 (C))', () => {
  it('the router id is in the sentence, never in the fact; the page writes the flag and the count', () => {
    const m = modelMeasure('openai/gpt-5.1:free', { model: 'claude-sonnet-5-5', source: '.env MAIN_AGENT_MODEL', key: 'env' })
    expect(m.text).toContain('openai/gpt-5.1:free (mérve)')
    expect(operatorFact(m.fact)?.params).toMatchObject({ measured: null, measured_other: true, differs: true })
    expect(JSON.stringify(operatorFact(m.fact))).not.toContain('gpt')
    expect(shown('en', m)).toContain("the provider's own model (measured; the id is not shown in this view)")
    const fb = fallbackMeasure({ enabled: true, chain: ['claude-opus-5-5', 'srv1.example.com/x', 'qwen3:8b'] })
    expect(operatorFact(fb.fact)?.params).toEqual({ enabled: true, chain: ['claude-opus-5-5'], hidden: 2 })
    expect(JSON.stringify(operatorFact(fb.fact))).not.toMatch(/srv1|qwen/)
    expect(shown('en', fb)).toBe('on · claude-opus-5-5 + 2 more, not shown in this view')
  })
  it('the two new texts have keys in hu and en', () => {
    for (const k of ['model_measured_other', 'fallback_hidden']) {
      expect(LANG.hu![`operator.health.value.${k}`], k).toBeTruthy()
      expect(LANG.en![`operator.health.value.${k}`], k).toBeTruthy()
    }
  })
})

describe('MARVEEN: the model mismatch is measured, not only carried', () => {
  it('a measured model other than the configured one says so in the text and in the fact', () => {
    const m = modelMeasure('claude-sonnet-5-5', { model: 'claude-opus-5-5[1m]', source: '.claude/settings.json', key: 'settings' })
    expect(m.text).toContain(' · ELTÉR a beállítottól')
    expect(operatorFact(m.fact)?.params?.differs).toBe(true)
    expect(shown('en', m)).toContain('DIFFERS from the setting')
    const same = modelMeasure('claude-opus-5-5', { model: 'claude-opus-5-5[1m]', source: '.env MAIN_AGENT_MODEL', key: 'env' })
    expect(operatorFact(same.fact)?.params?.differs).toBe(false)
    expect(same.text).not.toContain('ELTÉR')
  })
})

describe('the listed branches without a fact', () => {
  for (const c of NO_FACT) {
    it(`${c.row}: ${c.name} -> the page's fixed line`, () => {
      if (c.layer === 'schema') expect(c.m.fact).toBeDefined()
      else expect(c.m.fact, 'the measure itself gives no fact').toBeUndefined()
      expect(operatorFact(c.m.fact)).toBeUndefined()
      expect(shown('hu', c.m)).toBeNull()
    })
  }
})

describe('the codes and the page agree, both ways', () => {
  const sample: Record<string, HealthFact> = {}
  for (const c of CASES) { const f = operatorFact(c.m.fact); if (f) sample[f.code] ??= f }
  sample.collect_failed = { code: 'collect_failed' }

  it('every code with a measured case has a page text in both languages', () => {
    for (const f of Object.values(sample)) {
      expect(PAGE.hu(f), f.code).toBeTruthy()
      expect(PAGE.en(f), f.code).toBeTruthy()
    }
  })

  it('a code the page does not know, or a known one with a missing text param, gives no line (never a raw code)', () => {
    expect(PAGE.hu({ code: 'brand_new_code', params: {} })).toBeNull()
    expect(PAGE.hu({ code: '__proto__' })).toBeNull()
    expect(PAGE.hu({ code: 'auth', params: { mode: 'brand_new_mode' } })).toBeNull()
    expect(PAGE.hu({ code: 'model', params: { measured: null, configured: 'x', source: 'elsewhere', differs: false } })).toBeNull()
    expect(PAGE.hu(null)).toBeNull()
  })

  it('every code in the schema has a measured case here (the coverage grows with the code list)', () => {
    const covered = new Set(Object.keys(sample))
    const pending = Object.keys(HEALTH_FACT_SCHEMA).filter(c => !covered.has(c))
    expect(pending).toEqual(PENDING_BLOCK_CODES)
  })
})

// ---- Samu 92473: every notMeasurable() call site, accounted for -------------------------------------------------
// Each call's argument, as written in system-status.ts, with where its row stands for the operator. A new call
// fails this test until it is placed here: either it has a code, or its row is not one the operator sees.
type Place = { code: string } | { notOperator: string }
const NOT_MEASURABLE_SITES: Array<[string, Place]> = [
  ["'nincs ilyen ablak a leolvasásban'", { code: 'quota_window_missing' }],
  ["'az ablak lejárt, azóta nincs új leolvasás'", { code: 'quota_window_expired' }],
  ['why', { code: 'quota_missing' }],
  ['`elavult leolvasás, ${formatDuration(age)}`', { code: 'quota_stale' }],
  ["'a keret-leolvasás nem hordozza a csomag nevét'", { code: 'plan_unknown' }],
  ["'a tmux session nem található'", { code: 'session_missing' }],
  ["'nincs assistant-sor a transzkriptben'", { code: 'model' }],
  ["'nincs env-token; a CLI saját bejelentkezése'", { code: 'auth' }],
  ["'nincs usage a transzkriptben'", { code: 'context' }],
  ["'nincs transzkript'", { code: 'cache_no_transcript' }],
  ["'nincs usage az utolsó 24 órában'", { code: 'cache_no_usage' }],
  ["'az állapotfájlban nincs cache-útvonal'", { code: 'patch_no_root' }],
  ['store.error', { code: 'storage' }],
  ["'stat hiba'", { code: 'storage' }],
  ["'nincs bot-token a Discord csatorna .env-jében'", { notOperator: 'Párosítás' }],
  ["'a token nem a szokott alakú'", { notOperator: 'Párosítás' }],
  ["'nincs DISCORD_OWNER_USER_ID'", { notOperator: 'Párosítás' }],
  // SLACKCMD1211: the Slack CSATORNA block (a /status from the owner's Slack DM), not an operator row
  ["'nincs xoxb bot-token a fő Slack csatorna .env-jében'", { notOperator: 'Párosítás' }],
  ["'nincs SLACK_OWNER_USER_ID'", { notOperator: 'Párosítás' }],
  ["'nincs bot-token a csatorna .env-jében'", { notOperator: 'Párosítás' }],
  ["'a bot neve még nincs lekérdezve'", { notOperator: 'Párosítás' }],
  ["'nincs ALLOWED_CHAT_ID'", { notOperator: 'Párosítás' }],
  ["'nincs párosított gazda'", { notOperator: 'Chat-parancsok' }],
]

function notMeasurableCalls(): string[] {
  const src = readFileSync(new URL('../web/system-status.ts', import.meta.url), 'utf-8')
  const out: string[] = []
  for (let i = src.indexOf('notMeasurable('); i >= 0; i = src.indexOf('notMeasurable(', i + 1)) {
    let depth = 1
    let j = i + 'notMeasurable('.length
    const start = j
    while (depth) { const c = src[j++]; if (c === '(') depth++; else if (c === ')') depth-- }
    out.push(src.slice(start, j - 1))
  }
  return out.filter(a => a !== 'reason: string')
}

describe('Samu 92473: coverage, listed', () => {
  it('every notMeasurable() call site has a code or a row the operator does not see', () => {
    expect(notMeasurableCalls().sort()).toEqual(NOT_MEASURABLE_SITES.map(([a]) => a).sort())
    const operatorLabels = new Set(Object.values(OPERATOR_HEALTH_ROWS).flatMap(b => Object.keys(b.rows)))
    for (const [arg, place] of NOT_MEASURABLE_SITES) {
      if ('code' in place) expect(Object.hasOwn(HEALTH_FACT_SCHEMA, place.code), arg).toBe(true)
      else expect(operatorLabels.has(place.notOperator), arg).toBe(false)
    }
  })

  // Samu #3412 note 2: the measure-level drops, plus the schema-level ones a usual input can reach. Other schema drops
  // (a percent above the cap, a fraction where a whole number goes) are the schema's own guard, pinned in
  // operator-health-facts.test.ts, not a branch of a collector.
  it('the measure-level branches without a fact, and the listed schema-level ones, are exactly these', () => {
    expect(NO_FACT.map(c => `${c.row}: ${c.name}`)).toEqual([
      'version: git answered in another shape',
      'version: package.json without a version',
      'fallback: a chain longer than the bound',
      'model: a configured id outside the model shape',
      'runs: an outcome the page does not know (the column is free text)',
      'runs: a status the page does not know',
      'telegram_patch: a cache folder that is not a version',
      'claude_code: an answer that is not a version',
      'claude_code: a host name in the version place',
    ])
  })

  // Samu #3412 note 5: collect_failed counts as a fact here, so on a machine without `claude` or `tmux` this pins the
  // row count and that the page writes every row, not what each row measured; the per-branch cases above do that.
  it('the 17 operator rows each give a fact the page writes, from the live collectors here (collect_failed counts)', async () => {
    initDatabase(':memory:')
    const blocks = projectSystemStatus(await getSystemStatus({ noCache: true, specs: liveBlockSpecs() }))
    const rows = blocks.flatMap(b => b.rows.map(r => ({ key: `${b.key}.${r.key}`, code: r.fact?.code })))
    expect(rows).toHaveLength(17)
    expect(rows.filter(r => !r.code)).toEqual([])
    for (const b of blocks) for (const r of b.rows) expect(PAGE.hu(r.fact), `${b.key}.${r.key}`).toBeTruthy()
  }, 20_000)
})

/** Codes of blocks whose rows are not yet measured in this PR; each block commit empties its part. */
const PENDING_BLOCK_CODES: string[] = []
