// MAINAUTH1107 (APIKULCSINDITAS1004 A): which credential the MAIN agent's pane runs on, decided in ONE place and
// applied by every path that launches it (channels.sh at boot through scripts/main-agent-auth.mjs, the dashboard's
// respawns in channel-monitor.ts, and the two bash watchdogs through the same helper).
//
// Why one place: the pane-auth file alone does not decide. A dashboard restart on Linux (and on macOS without the
// channels plist) is a `tmux respawn-pane`, not a channels.sh run, so a file only channels.sh writes keeps the old
// mode; and after that file the config branch (CFG_ENV) and the tmux global env add the OAuth token again. So every
// launch path calls applyMainAuth() right before it starts the pane, and every launch command sources the post-file
// right after its config branch (a static piece: the builders carry no mode logic).
//
// Measured 2026-11-07 on Claude Code 2.1.319 (agents/geri/work/apikulcs/meres.md, probe4): key + OAuth token + an
// approved stamp runs on the key without blocking, but the CLI warns "Both CLAUDE_CODE_OAUTH_TOKEN and
// ANTHROPIC_API_KEY set" and itself says to unset the token. So api mode is exactly one credential.
//
// Modes (the main agent's agent-config.json authMode, written by the owner-gated dashboard switch):
// - shared (default): the install mode decides (auth-key-mode.ts). On a subscription install the main pane gets NO
//   key (before this, it sourced the .env key and stopped at "Detected a custom API key"); on a key-only install it
//   runs on the key, stamped into its config dir's .claude.json, as the fleet does.
// - api: the key (vault agent-<main>-api-key, else .env) and no token, stamped into the main config dir's
//   .claude.json. On a non-isolated main that is the shared ~/.claude.json: the switch says so before Apply, and a
//   ledger removes exactly this approval again when the mode or the key changes (Samu 72304).
//   A conflict resolves to the side that does not bill, with a reason: an own-login config dir (explicit/rotated),
//   a token-mode rotated plan, a custom provider, or no key at all.
//
// SUBMARKER1217: a subscription marker (<install>/.env.sub-required, the lowercase hex sha256 of one OAuth token)
// pins the main pane to exactly that token from the install's .env. While it exists, the launch is MARKED: it runs on
// that token, with no key, no fleet or plan token and no custom endpoint, or it does not start at all (a named reason,
// never a fallback). It is decided before the modes above; without the marker nothing here changes.

import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { atomicWriteFileSync } from './atomic-write.js'
import { envFileValue, authKeyModeFrom, type AuthKeyMode } from './auth-key-mode.js'
import { readAgentAuthMode, readAgentCustomProvider, readJsonObjectForWrite } from './agent-config.js'
import { getSecret } from './vault.js'
import { managedSettingsPath } from './org-managed-settings.js'
import { MAIN_AGENT_ID, PROJECT_ROOT, STORE_DIR } from '../config.js'

export type MainCfgKind = 'own-login' | 'plan-token' | 'isolated' | 'shared'
// SUBMARKER1217: 'marked' runs on the marker's token; 'stopped' is a marked launch that must not start.
export type MainAuthEffective = 'api' | 'subscription' | 'keyonly' | 'none' | 'marked' | 'stopped'
export type MainAuthConflict = 'own-login' | 'plan-token' | 'custom-provider' | 'no-key' | 'own-team'
  | 'marker-unreadable' | 'marker-token' | 'marker-api-mode' | 'marker-own-login' | 'marker-custom-provider' | 'marker-base-url'
  | 'marker-settings-credential' | 'marker-stored-login'
  // SUBMARKER1217: never a decision, only a launch's verdict: the marked files did not land, or the decision did not
  // come back at all (no node or dist, an older dist, an error) while the marker exists.
  | 'marker-write-failed' | 'marker-undecided'
type CredVar = 'CLAUDE_CODE_OAUTH_TOKEN' | 'ANTHROPIC_API_KEY' | 'ANTHROPIC_AUTH_TOKEN' | 'ANTHROPIC_BASE_URL'
  | 'ANTHROPIC_CUSTOM_HEADERS' | 'CLAUDE_CONFIG_DIR' | typeof MARKER_PROVIDER_SWITCHES[number]

/** SUBMARKER1217: the marker, evaluated against the install's .env (never carries the token when not ok). */
export type SubscriptionMarker = { ok: true; token: string } | { ok: false; reason: 'marker-unreadable' | 'marker-token' }

export interface MainAuthInputs {
  /** The main agent's agent-config.json authMode ('own_team' is not offered for the main agent). */
  authMode: 'shared' | 'api' | 'own_team'
  installMode: AuthKeyMode
  /** The vault key agent-<main>-api-key ('' = none). */
  vaultKey: string
  /** .env ANTHROPIC_API_KEY ('' = none). */
  envKey: string
  /** .env CLAUDE_CODE_OAUTH_TOKEN, else the fleet token file ('' = none). */
  oauthToken: string
  cfgKind: MainCfgKind
  /** The main config dir for isolated/plan-token/own-login; null on the shared root. */
  cfgDir: string | null
  customProvider: boolean
  /** SUBMARKER1217: the subscription marker (null or absent = no marker file: the launch is not marked). */
  marker?: SubscriptionMarker | null
  /** .env ANTHROPIC_BASE_URL ('' or absent = none): a marked token must reach the default endpoint. */
  envBaseUrl?: string
  /** SUBMARKER1217: what in a Claude settings file would put another credential, provider or endpoint in front of the
   *  marked token ('' or absent = nothing; the file kind and the key, never a value). Gathered for a marked launch only. */
  settingsCredential?: string
  /** SUBMARKER1217 (review): true when the Claude config dir a marked launch checked (cfgDir, else <home>/.claude)
   *  holds a stored Claude Code login (.credentials.json), which Claude Code uses in place of
   *  CLAUDE_CODE_OAUTH_TOKEN. Gathered for a marked launch only; the file is never read. */
  storedLogin?: boolean
  home?: string
}

export interface MainAuthDecision {
  configured: 'shared' | 'api'
  effective: MainAuthEffective
  keySource: 'vault' | 'env' | null
  /** The key the pane-auth file exports ('' = none). */
  key: string
  /** The token the pane-auth file exports ('' = none). */
  token: string
  /** Unset right AFTER the config branch (the post-file), so CFG_ENV and the tmux global env cannot add it back. */
  postUnset: CredVar[]
  /** SUBMARKER1217: the post-file also exports the token, so a config branch cannot replace it (marked only). */
  postExportToken: boolean
  /** The .claude.json the key is approved in (null = no stamp). */
  stampTarget: string | null
  /** True for the switch's own approval (api mode): recorded in the ledger, removed when no longer wanted. */
  ledgered: boolean
  conflict: MainAuthConflict | null
}

/** The config-dir mode as scripts/main-agent-isolated-config.mjs prints it ('' = nothing printed: the shared root). */
export function cfgKindFromHelperMode(mode: string): MainCfgKind {
  if (mode === 'explicit' || mode === 'rotated') return 'own-login'
  if (mode === 'token') return 'plan-token'
  if (mode === 'isolated') return 'isolated'
  return 'shared'
}

/** The same, from the dashboard's MainConfigDecision fields. */
export function cfgKindFromDecision(c: { isolatedConfigDir: string | null; ownCredentials: boolean; tokenSecretId?: string | null }): MainCfgKind {
  if (!c.isolatedConfigDir) return 'shared'
  if (c.ownCredentials) return 'own-login'
  if (c.tokenSecretId) return 'plan-token'
  return 'isolated'
}

function stampTargetFor(i: MainAuthInputs): string | null {
  if (i.cfgKind === 'own-login') return null // CFG_ENV unsets the key there: nothing would use the approval
  if ((i.cfgKind === 'isolated' || i.cfgKind === 'plan-token') && i.cfgDir) return join(i.cfgDir, '.claude.json')
  return join(i.home ?? homedir(), '.claude.json')
}

const MARKER_FILE = '.env.sub-required'
const MARKER_HASH = /^[0-9a-f]{64}$/
const MARKER_COUNTED_LINE = /^(export\s+)?CLAUDE_CODE_OAUTH_TOKEN\s*=/
const MARKER_PLAIN_PREFIX = 'CLAUDE_CODE_OAUTH_TOKEN='

/** SUBMARKER1217: the marker file of an install. */
export function subscriptionMarkerPath(projectRoot: string): string {
  return join(projectRoot, MARKER_FILE)
}

/** SUBMARKER1217, pure: does the install's .env hold exactly the one token the marker names?
 *  markerText null = the marker exists but could not be read as a regular file. Strict on purpose: an ambiguous .env
 *  (two token lines, an `export` form, quotes, spaces) is a stop, never a guess about which line a reader would take. */
export function evaluateSubscriptionMarker(markerText: string | null, envText: string): SubscriptionMarker {
  if (markerText === null) return { ok: false, reason: 'marker-unreadable' }
  const expected = markerText.replace(/\s+$/, '')
  if (!MARKER_HASH.test(expected)) return { ok: false, reason: 'marker-token' }
  const counted = envText.split('\n').filter((l) => MARKER_COUNTED_LINE.test(l.replace(/^[ \t]+/, '')))
  if (counted.length !== 1 || !counted[0].startsWith(MARKER_PLAIN_PREFIX)) return { ok: false, reason: 'marker-token' }
  let value = counted[0].slice(MARKER_PLAIN_PREFIX.length)
  if (value.endsWith('\r')) value = value.slice(0, -1)
  if (!value || /[\s"']/.test(value)) return { ok: false, reason: 'marker-token' }
  if (createHash('sha256').update(value, 'utf8').digest('hex') !== expected) return { ok: false, reason: 'marker-token' }
  return { ok: true, token: value }
}

/** SUBMARKER1217: null when the install has no marker; otherwise the marker evaluated against envText. Anything but a
 *  readable regular file (a symlink, even a dangling one, a directory, an lstat or read error) is unreadable. */
export function readSubscriptionMarker(projectRoot: string, envText: string): SubscriptionMarker | null {
  const path = subscriptionMarkerPath(projectRoot)
  let isFile: boolean
  try {
    isFile = lstatSync(path).isFile()
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    return evaluateSubscriptionMarker(null, envText)
  }
  if (!isFile) return evaluateSubscriptionMarker(null, envText)
  let text: string
  try { text = readFileSync(path, 'utf-8') } catch { return evaluateSubscriptionMarker(null, envText) }
  return evaluateSubscriptionMarker(text, envText)
}

/** SUBMARKER1217: true unless the marker is certainly absent (a dangling symlink or an unreadable path counts). */
export function hasSubscriptionMarker(projectRoot: string): boolean {
  try {
    lstatSync(subscriptionMarkerPath(projectRoot))
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ENOENT'
  }
}

/** SUBMARKER1217: Claude Code's provider selectors (its env-var reference lists these six): any one of them set sends
 *  the session to another provider, whatever token is exported. A marked pane unsets them, and a settings file may
 *  not set them. A provider's own endpoint and key variables only count once its selector is set. */
export const MARKER_PROVIDER_SWITCHES = [
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
] as const

/** SUBMARKER1217: the env-block keys of a Claude settings file that would put another credential, provider or endpoint
 *  in front of the marked token: a settings file's env value overwrites the same variable exported in the shell, so
 *  the post-file's unset does not reach it, and a key there, a cloud-provider switch or an apiKeyHelper outranks
 *  CLAUDE_CODE_OAUTH_TOKEN (or sends it elsewhere). ANTHROPIC_CUSTOM_HEADERS counts too: a header there can carry
 *  another Authorization or x-api-key. */
export const MARKER_SETTINGS_ENV_KEYS = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_OAUTH_TOKEN',
  ...MARKER_PROVIDER_SWITCHES,
] as const

/** SUBMARKER1217: the settings files the main pane's Claude Code reads, by kind: its config dir's own and its cached
 *  copy of the organization's server-managed settings (the shared root: <home>/.claude), the project's two, the
 *  machine's managed one and the managed drop-in directory next to it (managed-settings.d, every *.json in it merged
 *  after managed-settings.json, hidden files skipped). An empty cfgDir counts as none, as in decideMainAuth. */
export function markerSettingsFiles(projectRoot: string, cfgDir: string | null, home: string,
  managed: string = managedSettingsPath()): Array<{ kind: string; path: string; dir?: true }> {
  const cfg = cfgDir || join(home, '.claude')
  return [
    { kind: 'user settings', path: join(cfg, 'settings.json') },
    { kind: 'server-managed settings', path: join(cfg, 'remote-settings.json') },
    { kind: 'project settings', path: join(projectRoot, '.claude', 'settings.json') },
    { kind: 'project local settings', path: join(projectRoot, '.claude', 'settings.local.json') },
    { kind: 'managed settings', path: managed },
    { kind: 'managed settings drop-in', path: join(dirname(managed), 'managed-settings.d'), dir: true },
  ]
}

/** SUBMARKER1217: the settings keys naming a program whose output Claude Code sends as a credential or as headers. */
export const MARKER_SETTINGS_HELPER_KEYS = ['apiKeyHelper', 'customHeadersHelper'] as const

/** SUBMARKER1217: '' when no file puts another credential, provider or endpoint in front of the marked token, else
 *  what does (the file kind and the key, never a value). A missing or blank file is nothing; a file that exists but
 *  cannot be read or parsed counts, since nothing in it can be ruled out. Only an absent, null or empty value is
 *  nothing (Claude Code takes an empty env value as unset); any other value counts, whatever the running Claude
 *  Code would make of it, and so does CLAUDE_CODE_OAUTH_TOKEN in the project files that newer versions ignore it in:
 *  a wrong stop is loud, a wrong pass would be silent. */
export function settingsCredentialSource(files: ReadonlyArray<{ kind: string; path: string; dir?: true }>): string {
  for (const f of files) {
    if (f.dir) {
      // A drop-in directory: a missing one is nothing, one that cannot be listed counts; its files in merge order.
      let names: string[]
      try { names = readdirSync(f.path) } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue
        return `${f.kind}: unreadable`
      }
      const found = settingsCredentialSource(names.filter((n) => n.endsWith('.json') && !n.startsWith('.')).sort()
        .map((n) => ({ kind: f.kind, path: join(f.path, n) })))
      if (found) return found
      continue
    }
    let text: string
    try { text = readFileSync(f.path, 'utf-8') } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue
      return `${f.kind}: unreadable`
    }
    if (text.trim() === '') continue
    let raw: unknown
    try { raw = JSON.parse(text) } catch { return `${f.kind}: not valid JSON` }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const s = raw as Record<string, unknown>
    for (const h of MARKER_SETTINGS_HELPER_KEYS) {
      if (s[h] !== undefined && s[h] !== null && String(s[h]) !== '') return `${f.kind}: ${h}`
    }
    const env = s.env && typeof s.env === 'object' && !Array.isArray(s.env) ? s.env as Record<string, unknown> : {}
    for (const k of MARKER_SETTINGS_ENV_KEYS) {
      if (env[k] !== undefined && env[k] !== null && String(env[k]) !== '') return `${f.kind}: env ${k}`
    }
  }
  return ''
}

/** SUBMARKER1217 (review): is there a stored Claude Code login in the config dir a marked launch checks? Only
 *  lstat, never a read. Absent (ENOENT, or ENOTDIR on the way) is no; anything that is there, whatever its type
 *  (file, directory, symlink, a dangling one too), is yes, and so is any other error: it cannot be ruled out. An
 *  empty cfgDir counts as none, as in decideMainAuth. */
export function storedLoginPresent(cfgDir: string | null, home: string): boolean {
  const path = join(cfgDir || join(home, '.claude'), '.credentials.json')
  try {
    lstatSync(path)
    return true
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return !(code === 'ENOENT' || code === 'ENOTDIR')
  }
}

function stoppedDecision(i: MainAuthInputs, reason: MainAuthConflict): MainAuthDecision {
  return {
    configured: i.authMode === 'api' ? 'api' : 'shared', effective: 'stopped', keySource: null, key: '', token: '',
    postUnset: [], postExportToken: false, stampTarget: null, ledgered: false, conflict: reason,
  }
}

/** Pure: what the main pane runs on, from the inputs alone. */
export function decideMainAuth(i: MainAuthInputs): MainAuthDecision {
  // SUBMARKER1217: a marked launch is decided first and never falls back. The marker does not override a mode the
  // owner chose (api, a custom provider, an own login): those are stops with a reason, not a silent switch.
  if (i.marker) {
    if (!i.marker.ok) return stoppedDecision(i, i.marker.reason)
    if (i.authMode !== 'shared') return stoppedDecision(i, 'marker-api-mode')
    if (i.customProvider) return stoppedDecision(i, 'marker-custom-provider')
    if (i.cfgKind === 'own-login') return stoppedDecision(i, 'marker-own-login')
    if ((i.envBaseUrl ?? '').trim() !== '') return stoppedDecision(i, 'marker-base-url')
    if ((i.settingsCredential ?? '') !== '') return stoppedDecision(i, 'marker-settings-credential')
    if (i.storedLogin) return stoppedDecision(i, 'marker-stored-login')
    // With no config dir the settings were checked in <home>/.claude (markerSettingsFiles); an inherited
    // CLAUDE_CONFIG_DIR would make the pane read another dir's settings, so that pane drops it (a launch with a
    // config dir exports its own dir, the one that was checked).
    return {
      configured: 'shared', effective: 'marked', keySource: null, key: '', token: i.marker.token,
      postUnset: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS',
        ...MARKER_PROVIDER_SWITCHES, ...(i.cfgDir ? [] : ['CLAUDE_CONFIG_DIR' as const])],
      postExportToken: true, stampTarget: null, ledgered: false, conflict: null,
    }
  }
  const configured: 'shared' | 'api' = i.authMode === 'api' ? 'api' : 'shared'
  let conflict: MainAuthConflict | null = i.authMode === 'own_team' ? 'own-team' : null
  if (configured === 'api') {
    const key = (i.vaultKey || i.envKey).trim()
    if (i.customProvider) conflict = 'custom-provider'
    else if (i.cfgKind === 'own-login') conflict = 'own-login'
    else if (i.cfgKind === 'plan-token') conflict = 'plan-token'
    else if (!key) conflict = 'no-key'
    else {
      return {
        configured, effective: 'api', keySource: i.vaultKey.trim() ? 'vault' : 'env', key, token: '',
        postUnset: ['CLAUDE_CODE_OAUTH_TOKEN'], postExportToken: false, stampTarget: stampTargetFor(i), ledgered: true, conflict: null,
      }
    }
  }
  // shared, or api that fell back: the install mode decides (B's rule), never billing a key the owner did not choose.
  if (i.installMode === 'subscription') {
    return {
      configured, effective: 'subscription', keySource: null, key: '', token: i.oauthToken,
      postUnset: ['ANTHROPIC_API_KEY'], postExportToken: false, stampTarget: null, ledgered: false, conflict,
    }
  }
  if (i.installMode === 'keyonly' && i.envKey.trim()) {
    return {
      configured, effective: 'keyonly', keySource: 'env', key: i.envKey.trim(), token: '',
      postUnset: [], postExportToken: false, stampTarget: stampTargetFor(i), ledgered: false, conflict,
    }
  }
  return { configured, effective: 'none', keySource: null, key: '', token: '', postUnset: [], postExportToken: false, stampTarget: null, ledgered: false, conflict }
}

export interface MainAuthPaths {
  paneAuth: string
  paneAuthPost: string
  ledger: string
  launched: string
}

export function mainAuthPaths(storeDir: string): MainAuthPaths {
  return {
    paneAuth: join(storeDir, '.channels-pane-auth'),
    paneAuthPost: join(storeDir, '.channels-pane-auth-post'),
    ledger: join(storeDir, '.main-auth-stamps.json'),
    launched: join(storeDir, '.main-auth-launched'),
  }
}

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
const suffixOf = (key: string) => key.trim().slice(-20)
const hashOf = (suffix: string) => createHash('sha256').update(suffix).digest('hex')

type LedgerEntry = { target: string; hash: string }

function readLedger(p: string): LedgerEntry[] {
  try {
    const v = JSON.parse(readFileSync(p, 'utf-8'))
    return Array.isArray(v) ? v.filter((e) => e && typeof e.target === 'string' && typeof e.hash === 'string') : []
  } catch { return [] }
}

/** Adds the suffix to approved and takes it out of rejected (an old "No" at the prompt; measured on 2.1.319 that
 *  approved wins when both hold it, so this is tidiness, not a fix). Refuses a corrupt .claude.json (JSONCLOBBER926B).
 *  Returns 'added' only when THIS call put the suffix into approved: an approval that was already there (the owner's
 *  own Yes in a terminal, a key-only stamp of the same key) is not the switch's, so it is never ledgered. */
function stampApproved(target: string, suffix: string, clearRejected: boolean): 'added' | 'present' {
  const data = readJsonObjectForWrite(target)
  const existing = (data.customApiKeyResponses && typeof data.customApiKeyResponses === 'object' && !Array.isArray(data.customApiKeyResponses))
    ? data.customApiKeyResponses as Record<string, unknown>
    : {}
  const approved = Array.isArray(existing.approved) ? existing.approved as unknown[] : []
  const rejected = Array.isArray(existing.rejected) ? existing.rejected as unknown[] : []
  const nextRejected = clearRejected ? rejected.filter((s) => s !== suffix) : rejected
  const wasApproved = approved.includes(suffix)
  if (wasApproved && nextRejected.length === rejected.length) return 'present'
  data.customApiKeyResponses = {
    ...existing,
    approved: approved.includes(suffix) ? approved : [...approved, suffix],
    ...(Array.isArray(existing.rejected) || nextRejected.length ? { rejected: nextRejected } : {}),
  }
  atomicWriteFileSync(target, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
  return wasApproved ? 'present' : 'added'
}

/** A crash between atomicWriteFileSync's tmp write and its rename leaves `<file>.<pid>.<ts>.<hex>.tmp` (0600, the
 *  credential in it). Only those older than a minute: a concurrent launch may be between its write and rename now. */
function sweepStaleTmp(file: string, nowMs: number): void {
  try {
    const dir = dirname(file)
    const prefix = `${basename(file)}.`
    for (const f of readdirSync(dir)) {
      if (!f.startsWith(prefix) || !f.endsWith('.tmp')) continue
      const p = join(dir, f)
      try { if (nowMs - statSync(p).mtimeMs > 60_000) rmSync(p, { force: true }) } catch { /* gone already */ }
    }
  } catch { /* no dir yet */ }
}

/** Removes exactly the approvals whose suffix hashes to `hash`. A missing file is nothing to remove. */
function unstamp(target: string, hash: string): void {
  if (!existsSync(target)) return
  const data = readJsonObjectForWrite(target)
  const existing = data.customApiKeyResponses
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) return
  const resp = existing as Record<string, unknown>
  const approved = Array.isArray(resp.approved) ? resp.approved as unknown[] : []
  const kept = approved.filter((s) => typeof s !== 'string' || hashOf(s) !== hash)
  if (kept.length === approved.length) return
  data.customApiKeyResponses = { ...resp, approved: kept }
  atomicWriteFileSync(target, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
}

export interface ApplyResult {
  ok: boolean
  /** Names what failed (never a value): 'pane-auth', 'post', 'stamp', 'unstamp', 'ledger'. */
  failed: string[]
}

/** Writes what the decision says: the pane-auth file, the post-file, the stamp (+ ledger) and the launched record.
 *  Each step is tried even when an earlier one failed, and every failure is named in the result. */
export function applyMainAuth(d: MainAuthDecision, paths: MainAuthPaths, now: Date = new Date()): ApplyResult {
  // SUBMARKER1217: a stopped launch changes nothing: the pane it refuses must not get files, stamps or a record that
  // describe a launch that did not happen. Every launch path refuses to start on it (not ok).
  if (d.effective === 'stopped') return { ok: false, failed: [] }
  const failed: string[] = []
  sweepStaleTmp(paths.paneAuth, now.getTime())
  sweepStaleTmp(paths.paneAuthPost, now.getTime())
  // 1. pane-auth: sourced first by every launch (TOKENARGV929: the values never in argv).
  try {
    const lines = [
      ...(d.token ? [`export CLAUDE_CODE_OAUTH_TOKEN=${sq(d.token)}`] : []),
      ...(d.key ? [`export ANTHROPIC_API_KEY=${sq(d.key)}`] : []),
    ]
    if (lines.length) atomicWriteFileSync(paths.paneAuth, lines.join('\n') + '\n', { mode: 0o600 })
    else rmSync(paths.paneAuth, { force: true })
  } catch {
    failed.push('pane-auth')
    // The previous mode's credential must not be what the pane sources now; the caller falls back (channels.sh).
    try { rmSync(paths.paneAuth, { force: true }) } catch { /* reported above */ }
  }
  // 2. post-file: sourced right after the config branch. Always written (an empty file is a no-op), so a stale one
  //    from an earlier mode can never unset the credential this mode needs.
  try {
    // SUBMARKER1217: a marked launch also re-exports its token here, after the config branch, so a fleet or plan
    // token that branch exports can never be what the pane runs on.
    const post = [
      ...(d.postUnset.length ? [`unset ${d.postUnset.join(' ')}`] : []),
      ...(d.postExportToken && d.token ? [`export CLAUDE_CODE_OAUTH_TOKEN=${sq(d.token)}`] : []),
    ]
    atomicWriteFileSync(paths.paneAuthPost, post.length ? post.join('\n') + '\n' : '', { mode: 0o600 })
  } catch {
    failed.push('post')
    // A stale post-file from another mode could unset the very credential this mode needs: without one, nothing is
    // unset (the safe default).
    try { rmSync(paths.paneAuthPost, { force: true }) } catch { /* reported above */ }
  }
  // 3. stamps: the switch's own approval is ledgered; anything ledgered that is no longer wanted is removed.
  const wanted: LedgerEntry | null = d.stampTarget && d.key && d.ledgered ? { target: d.stampTarget, hash: hashOf(suffixOf(d.key)) } : null
  const ledger = readLedger(paths.ledger)
  const keep: LedgerEntry[] = []
  let wantedLedgered = false
  for (const e of ledger) {
    if (wanted && e.target === wanted.target && e.hash === wanted.hash) {
      // still ours, whatever happens to the stamp below: a failed re-stamp must not orphan the earlier approval
      if (!wantedLedgered) keep.push(e)
      wantedLedgered = true
      continue
    }
    try { unstamp(e.target, e.hash) } catch { failed.push('unstamp'); keep.push(e) }
  }
  if (d.stampTarget && d.key) {
    try {
      const r = stampApproved(d.stampTarget, suffixOf(d.key), true)
      if (wanted && r === 'added' && !wantedLedgered) keep.push(wanted)
    } catch { failed.push('stamp') }
  }
  try {
    if (keep.length || ledger.length) atomicWriteFileSync(paths.ledger, JSON.stringify(keep, null, 2) + '\n', { mode: 0o600 })
  } catch { failed.push('ledger') }
  // 4. what this launch runs on, for the dashboard ("configured" next to "running"). No value in it.
  // SUBMARKER1217: not for a marked launch whose files did not land: prepareMainAuth refuses that launch, and the
  // record keeps describing the pane that is still running.
  if (!markedWriteFailed(d, failed)) try {
    atomicWriteFileSync(paths.launched, JSON.stringify({
      configured: d.configured, effective: d.effective, keySource: d.keySource, stampTarget: d.stampTarget,
      conflict: d.conflict, at: now.toISOString(),
    }, null, 2) + '\n', { mode: 0o600 })
  } catch { /* informational only */ }
  return { ok: failed.length === 0, failed }
}

/** The OAuth token the way channels.sh reads it: .env first, else the fleet token file (trailing newlines dropped,
 *  as $(cat) does). */
export function readMainOauthToken(envText: string, tokenFile: string): string {
  const fromEnv = envFileValue(envText, 'CLAUDE_CODE_OAUTH_TOKEN')
  if (fromEnv) return fromEnv
  try {
    const t = readFileSync(tokenFile, 'utf-8').replace(/\n+$/, '')
    return t.trim() ? t : ''
  } catch { return '' }
}

/** VAULTUNREAD1107 (Dani 72334, Samu 72337): api mode and the vault cannot be read. Not "no key": the launch keeps the
 *  previous decision's files and the owner is told (channels.sh), instead of a silent switch to the subscription. */
export class MainAuthVaultUnreadable extends Error {
  readonly code = 'vault-unreadable'
}

/** SUBMARKER1217: a marked launch runs on its token only if both files carrying it were written. */
function markedWriteFailed(d: MainAuthDecision, failed: string[]): boolean {
  return d.effective === 'marked' && (failed.includes('pane-auth') || failed.includes('post'))
}

/** SUBMARKER1217: a marked launch that must not start. Carries the reason and, for some reasons, a detail (a settings
 *  file kind and key, or the files that could not be written), never a value. */
export class MainAuthMarkedStop extends Error {
  readonly code = 'marked-stop'
  constructor(readonly reason: MainAuthConflict, readonly configured: 'shared' | 'api', message: string,
    readonly detail: string = '') {
    super(message)
  }
}

/** Test seams of the gather: the install root, the main agent's id, the home of the shared root, the managed settings
 *  file (SUBMARKER1217). */
export interface MainAuthGatherOpts { projectRoot?: string; mainAgentId?: string; home?: string; managedSettings?: string }

/** The live inputs for the main agent (read at every launch: a key or token added later counts at once). */
export function gatherMainAuthInputs(cfgKind: MainCfgKind, cfgDir: string | null, opts: MainAuthGatherOpts = {}): MainAuthInputs {
  const root = opts.projectRoot ?? PROJECT_ROOT
  const main = opts.mainAgentId ?? MAIN_AGENT_ID
  let envText = ''
  try { envText = readFileSync(join(root, '.env'), 'utf-8') } catch { /* none */ }
  // SUBMARKER1217: first, so a marked launch never reads the vault (and can never end in 'kept').
  const marker = readSubscriptionMarker(root, envText)
  const storedLogin = marker === null ? false : storedLoginPresent(cfgDir, opts.home ?? homedir())
  const settingsCredential = marker === null ? ''
    : settingsCredentialSource(markerSettingsFiles(root, cfgDir, opts.home ?? homedir(), opts.managedSettings))
  const tokenFile = join(root, 'store', '.claude-oauth-token')
  let tokenFileNonEmpty = false
  try { tokenFileNonEmpty = readFileSync(tokenFile, 'utf-8').trim() !== '' } catch { /* none */ }
  const authMode = readAgentAuthMode(main)
  let vaultKey = ''
  if (marker === null) try {
    vaultKey = getSecret(`agent-${main}-api-key`) ?? ''
  } catch (err) {
    // getSecret fails closed (e.g. the Keychain is not reachable from a launchd job). For api mode that is NOT "no
    // key": deciding on it would unstamp the owner's approval and send a false "no key stored". Give up instead;
    // the caller keeps the files of the last launch (channels.sh: its bash fallback).
    if (authMode === 'api') throw new MainAuthVaultUnreadable(`main-auth: the vault is unreadable (${err instanceof Error ? err.name : 'error'}), this launch keeps the last decision`)
    vaultKey = ''
  }
  return {
    authMode,
    installMode: authKeyModeFrom({ envText, tokenFileNonEmpty }),
    vaultKey,
    envKey: envFileValue(envText, 'ANTHROPIC_API_KEY'),
    oauthToken: readMainOauthToken(envText, tokenFile),
    cfgKind,
    cfgDir,
    customProvider: !!readAgentCustomProvider(main),
    marker,
    envBaseUrl: envFileValue(envText, 'ANTHROPIC_BASE_URL'),
    settingsCredential,
    storedLogin,
  }
}

/** Gather, decide, apply: what every main launch path calls right before it starts the pane. */
export function prepareMainAuth(cfgKind: MainCfgKind, cfgDir: string | null, storeDir: string = STORE_DIR, opts: MainAuthGatherOpts = {}): { decision: MainAuthDecision; result: ApplyResult } {
  const inputs = gatherMainAuthInputs(cfgKind, cfgDir, opts)
  const decision = decideMainAuth(inputs)
  // SUBMARKER1217: a stop is thrown, not applied: every caller must refuse the launch, and nothing is written.
  if (decision.effective === 'stopped') {
    const reason = decision.conflict ?? 'marker-unreadable'
    const detail = reason === 'marker-settings-credential' ? inputs.settingsCredential ?? '' : ''
    throw new MainAuthMarkedStop(reason, decision.configured,
      `main-auth: subscription marker: launch stopped (${reason}${detail ? `: ${detail}` : ''})`, detail)
  }
  const result = applyMainAuth(decision, mainAuthPaths(storeDir))
  if (markedWriteFailed(decision, result.failed)) {
    const detail = result.failed.join(',')
    throw new MainAuthMarkedStop('marker-write-failed', 'shared', `main-auth: subscription marker: launch stopped (marker-write-failed: ${detail})`, detail)
  }
  // SUBMARKER1217 (review): a launch that is not stopped re-arms the owner notice of the next stop.
  clearMarkedStopNotice(storeDir)
  return { decision, result }
}

/** SUBMARKER1217 (review): the last marked stop announced to the owner, in the store dir. */
export const MARKED_STOP_NOTICE_STATE = '.main-auth-stop-notice.json'
export function markedStopNoticePath(storeDir: string = STORE_DIR): string {
  return join(storeDir, MARKED_STOP_NOTICE_STATE)
}

/** SUBMARKER1217 (review): the owner text of a marked stop. Never a credential value (reason and detail carry none). */
export function markedStopNotice(reason: MainAuthConflict, detail: string, where: 'launch' | 'respawn'): string {
  return `🔒 [Biztonság] ${where === 'respawn' ? 'A fő ügynök újraindítása elmaradt, a futó session megmarad' : 'A fő ügynök nem indult el'} (SUBMARKER1217): ${mainAuthConflictText(reason) ?? reason}. Ok: ${reason}${detail ? ` (${detail})` : ''}. Amíg ez fennáll, a fő ügynök ${where === 'respawn' ? 'nem indul újra' : 'nem indul el'}; a részletek a channels-failures.log-ban.`
}

/** SUBMARKER1217 (review): send at most one notice per distinct stop (reason + detail) until a launch is not stopped.
 *  The notice goes first: a record that cannot be written means the next stop announces again, never silence. */
export function announceMarkedStop(reason: MainAuthConflict, detail: string, opts: {
  where: 'launch' | 'respawn'; storeDir?: string;
  notify: (text: string) => void | Promise<void>;
  write?: (p: string, data: string) => void; onError?: (err: unknown) => void
}): { notice: string | null; recorded: boolean } {
  const onError = (err: unknown): void => { try { opts.onError?.(err) } catch { /* never throws */ } }
  try {
    const statePath = markedStopNoticePath(opts.storeDir ?? STORE_DIR)
    try {
      const prev = JSON.parse(readFileSync(statePath, 'utf-8')) as unknown
      if (prev && typeof prev === 'object' && !Array.isArray(prev)
        && (prev as Record<string, unknown>).reason === reason && (prev as Record<string, unknown>).detail === detail) {
        return { notice: null, recorded: false }
      }
    } catch { /* none, unreadable or corrupt: announce */ }
    const text = markedStopNotice(reason, detail, opts.where)
    try {
      const r = opts.notify(text)
      if (r && typeof (r as Promise<void>).then === 'function') (r as Promise<void>).then(undefined, onError)
    } catch (err) { onError(err) }
    let recorded = false
    try {
      ;(opts.write ?? atomicWriteFileSync)(statePath, JSON.stringify({ reason, detail }))
      recorded = true
    } catch (err) { onError(err) }
    return { notice: text, recorded }
  } catch (err) {
    onError(err)
    return { notice: null, recorded: false }
  }
}

export function clearMarkedStopNotice(storeDir: string = STORE_DIR): void {
  try { rmSync(markedStopNoticePath(storeDir), { force: true }) } catch { /* ignore */ }
}

/** SUBMARKER1217 (review): the default owner notifier. A dynamic import: this module stays light for the helper script. */
export function defaultMarkedStopNotifier(text: string): Promise<void> {
  return import('../notify.js').then((m) => m.notifySecurityEvent(text))
}

/** The owner-facing reason a configured api mode did not take effect (null when it did, or was not asked for). */
export function mainAuthConflictText(c: MainAuthConflict | null): string | null {
  switch (c) {
    case 'own-login': return 'the main agent has its own Claude login (MAIN_AGENT_CONFIG_DIR or a rotated plan), which takes precedence'
    case 'plan-token': return 'a rotated Claude plan with its own token is active for the main agent'
    case 'custom-provider': return 'the main agent runs on a custom provider'
    case 'no-key': return 'no API key is stored for the main agent, in the vault or in the install env file'
    case 'own-team': return 'own_team is not available for the main agent'
    // SUBMARKER1217: why a marked launch was refused (no value, only the marker's file name).
    case 'marker-unreadable': return 'the subscription marker (.env.sub-required) exists but cannot be read as a regular file'
    case 'marker-token': return 'the subscription marker is set, but the install env file does not hold exactly one matching CLAUDE_CODE_OAUTH_TOKEN line'
    case 'marker-api-mode': return 'the subscription marker is set, but the main agent is switched to an API key'
    case 'marker-own-login': return 'the subscription marker is set, but the main agent has its own Claude login, which would take precedence'
    case 'marker-custom-provider': return 'the subscription marker is set, but the main agent runs on a custom provider'
    case 'marker-base-url': return 'the subscription marker is set, but the install env file sets ANTHROPIC_BASE_URL'
    case 'marker-settings-credential': return 'the subscription marker is set, but a Claude settings file sets another credential, provider or endpoint (an env key, apiKeyHelper or customHeadersHelper)'
    case 'marker-stored-login': return 'the subscription marker is set, but the checked Claude config dir holds a stored Claude login (.credentials.json), which Claude Code would use instead of the marked token'
    case 'marker-write-failed': return 'the subscription marker is set, but the credential files of the launch could not be written'
    case 'marker-undecided': return 'the subscription marker is set, but the credential decision did not come back (no node or build, or an error)'
    default: return null
  }
}

/** What the last main launch ran on, from store/.main-auth-launched (null when no launch recorded it yet). */
export function readMainAuthLaunched(storeDir: string = STORE_DIR): { configured: string; effective: MainAuthEffective; conflict: MainAuthConflict | null } | null {
  try {
    const v = JSON.parse(readFileSync(mainAuthPaths(storeDir).launched, 'utf-8'))
    if (v && typeof v.effective === 'string') return v
  } catch { /* none yet */ }
  return null
}

/** True when the main pane runs on an API key (api, or a key-only install): an auth failure there is the key's,
 *  so no OAuth-token probe and no restart can heal it. */
export function mainLaunchedOnKey(storeDir: string = STORE_DIR): boolean {
  const l = readMainAuthLaunched(storeDir)
  return l?.effective === 'api' || l?.effective === 'keyonly'
}
