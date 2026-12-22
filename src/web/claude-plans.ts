// Named Claude subscription registry.
//
// A "plan" is a named Claude login: a label plus the CLAUDE_CONFIG_DIR that
// carries its credentials/plugins/sessions, tagged with whether it is a
// personal or a company/team subscription and whether external Channels use
// is allowed on it. Agents reference a plan by its stable `id` (per-agent
// `claudePlan` field) instead of repeating a raw config-dir path, so many
// agents can share one login and the operator can re-point an agent from the
// dashboard with a single field.
//
// This module was the READ + VALIDATE half in PR1. PR2b (see
// docs/superpowers/specs/2026-09-11-claude-key-rotation-design.md section 7)
// adds the WRITE half: writeClaudePlans() + the exported validatePlan(), used
// by the dashboard CRUD route so a malformed entry can never reach disk
// through a different gate than the one resolveClaudePlans() reads back
// through. It still does NOT wire the main agent (channels.sh), do drift
// detection, or perform any rotation -- those stay separate, gated follow-ups
// (PR2c / PR3). The launch integration for regular agents lives in
// agent-process.ts and is strictly additive: no plan set => existing
// behaviour.
//
// The store file (store/claude-plans.json) is operator-owned and edited via
// the dashboard; it is an array of raw plan objects. resolveClaudePlans() is
// kept pure (raw JSON string + homeDir in, validated array out) so it unit-
// tests without the fs, mirroring resolveClaudeConfigDir in agent-config.ts.

import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { atomicWriteFileSync } from './atomic-write.js'
import {
  expandAndValidateConfigDir,
  readAgentClaudeConfigDir,
  readAgentClaudePlan,
  listAgentNames,
} from './agent-config.js'
import { MAIN_AGENT_ID, PROJECT_ROOT } from '../config.js'
import { validUsageCapPercent } from '../claude-plan-rotation.js'

export const CLAUDE_PLANS_PATH = join(PROJECT_ROOT, 'store', 'claude-plans.json')

export type ClaudePlanType = 'personal' | 'team'

export interface ClaudePlan {
  /** Stable identifier referenced by an agent's `claudePlan` field. */
  id: string
  /** Human label shown in the dashboard dropdown. */
  label: string
  /** Absolute, launcher-validated CLAUDE_CONFIG_DIR for this login. Mutually
   *  exclusive with tokenSecretId -- see validatePlan(). */
  configDir?: string
  /** Vault secret id (src/web/vault.ts) holding a raw, portable long-lived
   *  token (`claude setup-token`'s printed output, `sk-ant-oat01-...`), as an
   *  alternative to configDir. Mutually exclusive with configDir.
   *
   *  Why: a configDir-mode plan needs an INTERACTIVE `claude setup-token` run
   *  ON the machine that will use it -- fine for a plan registered where it
   *  runs, painful for a remote/headless install (2026-09-12 incident: two
   *  plans got registered on a remote host with no credentials ever placed in
   *  their configDir, because the setup-token step was never run there, and
   *  the dashboard registration alone gave no signal that anything was
   *  missing). A token-mode plan needs no per-host step at all: the operator
   *  can run `claude setup-token` ANYWHERE with a browser and paste the
   *  resulting string into the plan.
   *
   *  Every token-mode plan shares the SAME generic isolated CLAUDE_CONFIG_DIR
   *  (ensureMainAgentIsolatedConfigDir, credential-less) -- rotation only
   *  changes which token is exported as CLAUDE_CODE_OAUTH_TOKEN at launch,
   *  exactly like the flotta's own token already works. See
   *  resolveMainAgentRotatedTokenSecretId() and
   *  buildMainSessionRespawnCmd()'s ownCredentials/tokenSecretId handling. */
  tokenSecretId?: string
  /** Personal subscription vs. company/team seat. */
  planType: ClaudePlanType
  /** Whether external Channels (Telegram etc.) may run on this plan. Team
   *  plans typically forbid it; the guardrail (PR3) reads this. */
  channelsAllowed: boolean
  /** Forward-compat drift-detection hints (PR3), unused in PR1. Optional so
   *  the schema does not need a migration when drift lands. */
  expectedOrgType?: string
  expectedEmail?: string
  /**
   * Absolute path of the Claude OAuth token FILE whose sessions run on this plan (an agent's `oauthTokenFile`,
   * or the fleet token store/.claude-oauth-token). Only a path, never the token: the plan cards use it to put a
   * model-limit line on the right card (src/web/model-limit-watch.ts planForAgent). Set by the owner.
   */
  tokenFile?: string
  /**
   * PLANUSAGECAP1213: owner-set usage cap, an integer 1..100, on both quota windows (5h and 7d). Rotation leaves
   * this plan when either window reaches it and never rotates onto it at/over it (src/claude-plan-rotation.ts
   * switchThresholds). Absent = the global ROTATION_GATE (90%). Set by the owner on the plan card.
   */
  usageCapPercent?: number
}

// Same shape rule as an agent's oauthTokenFile (agent-oauth-token-file.ts): absolute, plain characters, no "..".
const PLAN_TOKEN_FILE_ALLOWED = /^\/[A-Za-z0-9_./-]+$/
export function validPlanTokenFile(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const p = raw.trim()
  if (!p || !PLAN_TOKEN_FILE_ALLOWED.test(p) || p.split('/').some((seg) => seg === '..')) return null
  return p
}

// Plan ids (and token-mode's tokenSecretId, which doubles as a vault secret
// id) are used as HTML option values / shell-interpolated / looked up by
// string equality; keep them to a boring, injection-proof charset.
export const PLAN_ID_ALLOWED = /^[A-Za-z0-9_.-]+$/

// Stable vault secret id for a plan's token-mode credential, derived from the
// plan id (not random) so re-promoting a token for the same plan overwrites
// the same vault entry instead of orphaning the old one. This is the ONLY
// form validatePlan accepts for tokenSecretId (see below) -- PR #1304 review
// (b): letting a plan name ANY vault entry made deleteSecret (on plan
// delete/switch) a destructive primitive reachable by a typo, capable of
// wiping an unrelated credential (on one install, a live-prod-DB secret).
export const tokenSecretIdFor = (planId: string) => `claude-plan-token-${planId}`

const VALID_PLAN_TYPES = new Set<ClaudePlanType>(['personal', 'team'])

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0
}

// Validate a single raw entry into a ClaudePlan, or null if malformed. A bad
// entry is dropped rather than throwing so one typo in the registry cannot
// take down plan resolution for every other agent.
//
// Exported for the write API (PR2b, src/web/routes/claude-plans.ts): the
// route layer runs every create/update body through this exact function
// before it ever reaches writeClaudePlans(), so the write side accepts
// nothing that resolveClaudePlans() would then drop reading it back.
export function validatePlan(raw: unknown, homeDir: string): ClaudePlan | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>

  const id = isNonEmptyString(o.id) ? o.id.trim() : null
  if (!id || !PLAN_ID_ALLOWED.test(id)) return null

  if (!isNonEmptyString(o.label)) return null

  // Exactly one of configDir / tokenSecretId -- never both, never neither.
  // Both-set is rejected rather than silently preferring one: a caller that
  // sent both almost certainly has a bug, and guessing hides it.
  const hasConfigDir = isNonEmptyString(o.configDir)
  const hasTokenSecretId = isNonEmptyString(o.tokenSecretId)
  if (hasConfigDir === hasTokenSecretId) return null

  let configDir: string | undefined
  let tokenSecretId: string | undefined
  if (hasConfigDir) {
    // Same shell-safety gauntlet as the raw per-agent claudeConfigDir: the
    // path is inlined into the tmux launch command.
    const expanded = expandAndValidateConfigDir(o.configDir as string, homeDir)
    if (!expanded) return null
    configDir = expanded
  } else {
    // Not just charset-valid -- must be exactly THIS plan's own derived id.
    // A well-formed but foreign id (e.g. another secret's vault label) is
    // rejected here rather than accepted and later deleted by mistake.
    const tid = (o.tokenSecretId as string).trim()
    if (tid !== tokenSecretIdFor(id)) return null
    tokenSecretId = tid
  }

  const planType = o.planType
  if (typeof planType !== 'string' || !VALID_PLAN_TYPES.has(planType as ClaudePlanType)) {
    return null
  }
  if (typeof o.channelsAllowed !== 'boolean') return null

  const plan: ClaudePlan = {
    id,
    label: o.label.trim(),
    planType: planType as ClaudePlanType,
    channelsAllowed: o.channelsAllowed,
  }
  if (configDir) plan.configDir = configDir
  if (tokenSecretId) plan.tokenSecretId = tokenSecretId
  if (isNonEmptyString(o.expectedOrgType)) plan.expectedOrgType = o.expectedOrgType.trim()
  if (isNonEmptyString(o.expectedEmail)) plan.expectedEmail = o.expectedEmail.trim()
  // An invalid tokenFile is dropped, not fatal: the plan itself stays usable, only the card mapping is lost.
  const tf = validPlanTokenFile(o.tokenFile)
  if (tf) plan.tokenFile = tf
  // Same rule on read: an invalid cap is dropped (the global gate applies), the plan stays usable. The write
  // routes refuse an invalid cap before this (usageCapFieldError), so the owner never loses one silently.
  const cap = validUsageCapPercent(o.usageCapPercent)
  if (cap !== null) plan.usageCapPercent = cap
  return plan
}

/**
 * PLANUSAGECAP1213, write side: null when the body's usageCapPercent is absent, null/'' (= no cap) or valid;
 * otherwise the error text. The routes call it before validatePlan, which would only drop a bad value.
 */
export function usageCapFieldError(body: Record<string, unknown>): string | null {
  if (!Object.prototype.hasOwnProperty.call(body, 'usageCapPercent')) return null
  const v = body.usageCapPercent
  if (v === null || v === '' || validUsageCapPercent(v) !== null) return null
  return 'Invalid plan: usageCapPercent must be a whole number from 1 to 100, or null for no cap'
}

// Pure resolver: raw JSON text (array) + homeDir -> validated plans. Invalid
// entries are dropped; on duplicate ids the first occurrence wins (later ones
// are ignored) so ordering in the file is authoritative. Non-array / bad JSON
// yields an empty list.
export function resolveClaudePlans(rawJson: string, homeDir: string): ClaudePlan[] {
  let parsed: unknown
  try { parsed = JSON.parse(rawJson) } catch { return [] }
  if (!Array.isArray(parsed)) return []
  const out: ClaudePlan[] = []
  const seen = new Set<string>()
  for (const entry of parsed) {
    const plan = validatePlan(entry, homeDir)
    if (!plan || seen.has(plan.id)) continue
    seen.add(plan.id)
    out.push(plan)
  }
  return out
}

// Read + resolve the registry from disk. Missing file => empty list (the
// feature is opt-in: no registry means every agent keeps its current
// behaviour).
//
// Memoized by the file's mtime: the fleet-list poll resolves an agent's config
// dir on every tick (getAgentSummary -> resolveAgentConfigDir), so without a
// cache each poll re-reads + re-validates the whole registry per agent. The
// cache is invalidated automatically when the operator edits the file (mtime
// bumps); a missing file caches as an empty list under the sentinel mtime -1.
let plansCache: { mtimeMs: number; plans: ClaudePlan[] } | null = null

export function readClaudePlans(): ClaudePlan[] {
  let mtimeMs: number
  try { mtimeMs = statSync(CLAUDE_PLANS_PATH).mtimeMs } catch { mtimeMs = -1 }
  if (plansCache && plansCache.mtimeMs === mtimeMs) return plansCache.plans
  let plans: ClaudePlan[]
  if (mtimeMs === -1) {
    plans = []
  } else {
    let rawJson: string
    try { rawJson = readFileSync(CLAUDE_PLANS_PATH, 'utf8') } catch { rawJson = '' }
    plans = resolveClaudePlans(rawJson, homedir())
  }
  plansCache = { mtimeMs, plans }
  return plans
}

// Atomic overwrite of the whole registry (PR2b write API: create/update/
// delete all read-modify-write the full array and call this once). The mtime
// cache is reset immediately rather than left to the next statSync() to
// notice a bumped mtime -- two calls within the same filesystem timestamp
// resolution window would otherwise serve the pre-write cache straight back
// to a caller that just wrote fresh data (e.g. the route's own response, or a
// second write racing right behind it).
export function writeClaudePlans(plans: ClaudePlan[]): void {
  mkdirSync(dirname(CLAUDE_PLANS_PATH), { recursive: true })
  atomicWriteFileSync(CLAUDE_PLANS_PATH, JSON.stringify(plans, null, 2) + '\n')
  plansCache = null
}

// Resolve a single plan id to its plan, or null when the id is blank/unknown.
export function getClaudePlan(id: string | null | undefined): ClaudePlan | null {
  if (!id) return null
  return readClaudePlans().find(p => p.id === id) ?? null
}

// The one place that decides an agent's effective CLAUDE_CONFIG_DIR. Named plan
// wins over the raw claudeConfigDir; neither set => null (Claude Code default).
// EVERY read path (launch env, activeModel/contextTokens transcript lookup,
// conversation viewer) must go through this so the dashboard reads from the
// same projects dir the launcher actually wrote to. `planUnresolved` is true
// when the agent has a claudePlan set that no longer resolves (registry entry
// removed/renamed) -- callers that launch should surface it rather than
// silently fall back to the host login.
//
// SUBPLANTOKEN1110: a TOKEN-mode plan resolves too. Its config dir is the
// agent's own isolated dir (agents/<name>/.claude-config) -- the dir the
// launcher provisions anyway -- and `tokenSecretId` names the vault secret the
// launcher exports as CLAUDE_CODE_OAUTH_TOKEN. A plan switch therefore changes
// only the token, never the dir (memory, transcripts, settings stay). Before
// this, a token plan read as unresolved and the agent silently ran on the
// fleet token while the rotate endpoint answered 200.
export function resolveAgentConfigDir(
  name: string,
  projectRootOverride?: string,
): { configDir: string | null; planUnresolved: boolean; tokenSecretId: string | null } {
  const planId = readAgentClaudePlan(name)
  if (planId) {
    const plan = getClaudePlan(planId)
    if (plan?.configDir) return { configDir: plan.configDir, planUnresolved: false, tokenSecretId: null }
    if (plan?.tokenSecretId) {
      return { configDir: agentIsolatedConfigDir(name, projectRootOverride), planUnresolved: false, tokenSecretId: plan.tokenSecretId }
    }
    // A removed/renamed plan id: unresolved, and the launcher refuses it.
    return { configDir: readAgentClaudeConfigDir(name), planUnresolved: true, tokenSecretId: null }
  }
  return { configDir: readAgentClaudeConfigDir(name), planUnresolved: false, tokenSecretId: null }
}

/**
 * SUBPLANTOKEN1110: the token plans some SUB-agent runs on (its claudePlan field names a token-mode plan). The
 * main agent's rotation never targets one and the idle-plan probe never spends one (claude-plan-rotate-check-run.ts).
 * Pure over its inputs; the production call reads the agent list and each agent's config.
 */
export function subAgentTokenPlanIds(
  plans: ClaudePlan[],
  agentNames: string[] = listAgentNames(),
  planOf: (name: string) => string | null = readAgentClaudePlan,
  mainAgentId: string = MAIN_AGENT_ID,
): Set<string> {
  const tokenPlans = new Set(plans.filter((p) => p.tokenSecretId).map((p) => p.id))
  const out = new Set<string>()
  for (const name of agentNames) {
    if (name === mainAgentId) continue
    let id: string | null = null
    try { id = planOf(name) } catch { id = null }
    if (id && tokenPlans.has(id)) out.add(id)
  }
  return out
}

/** A sub-agent's isolated Claude config dir (agent-process.ts ensureIsolatedChannelConfigDir provisions it). */
export function agentIsolatedConfigDir(name: string, projectRootOverride?: string): string {
  return join(projectRootOverride ?? PROJECT_ROOT, 'agents', name, '.claude-config')
}

// The config root a READER must look in to find an agent's transcripts.
//
// resolveAgentConfigDir() answers what the operator CONFIGURED. That is the
// right question for the launcher, which then goes on to auto-provision an
// isolated config dir when nothing was configured (agent-process.ts:
// ensureIsolatedChannelConfigDir -> agents/<name>/.claude-config). It is the
// WRONG question for a reader, because the launcher's second step is invisible
// to it: the agent is writing into the isolated dir while the reader looks in
// ~/.claude.
//
// MEASURED 2026-08-21 07:03: every sub-agent's contextTokens on the dashboard
// was byte-identical at 04:09 and at 07:00, across three hours in which one of
// them ran a 12 MB catalogue audit. The live transcripts (agents/<name>/
// .claude-config/projects/...) carried that morning's mtime and 3-7 MB; the
// files actually being read (~/.claude/projects/-home-...-agents-<name>/) had
// all stopped on 2026-08-18 15:44 at 0.2-0.5 MB.
//
// Why that is worse than a stale number on a screen: context-restart-gate-
// runner.ts treats a null contextTokens as a fail-closed BLOCK. Here nothing
// was null -- the old files still existed, so the gate got a confident,
// three-day-old value and could not tell that it was blind. The same number
// feeds the model suggestion (routes/agents.ts).
//
// This deliberately probes the filesystem rather than re-deriving the
// launcher's decision (fleet token present? channel agent? auth mode?):
// duplicating that logic is how the two paths drifted apart in the first
// place. The isolated dir EXISTS only because the launcher provisioned it, so
// its presence is the launcher's own answer, read back.
// `projectRootOverride` exists for the tests: the isolated dir is found by
// probing the filesystem, so the probe root has to be redirectable to a
// fixture. Production callers pass nothing.
// `opts.history` is for a reader of what the agent WROTE, not of where it runs now (token-usage.ts): a dir the launcher
// left behind still holds the usage of its time, so that reader gets the probed dir whatever the launch record says.
export function resolveAgentConfigDirForRead(name: string, projectRootOverride?: string, opts: { history?: boolean } = {}): string | null {
  const configured = resolveAgentConfigDir(name, projectRootOverride).configDir
  if (configured) return configured
  const isolated = agentIsolatedConfigDir(name, projectRootOverride)
  // `projects` is what a transcript reader is after. Requiring it (rather than
  // just the directory) keeps a half-provisioned dir from shadowing the shared
  // root that the agent may genuinely still be using.
  if (!existsSync(join(isolated, 'projects'))) return null
  // ISSUE3679CGUARD1220 (marveen#3679): the dir also stays behind after the launcher stops using it (an agent moved
  // to a non-Claude model without a channel runs on the shared root). The launcher records the projects root of the
  // last launch; when that record names another root than this dir's, the dir is stale and the shared root is read.
  // No record (a launch before the record existed) keeps the probe's answer.
  if (opts.history) return isolated
  const launched = launchedProjectsRoot(name, projectRootOverride)
  if (launched !== null && resolvedPath(launched) !== resolvedPath(join(isolated, 'projects'))) return null
  return isolated
}

/** agent-config.json projectsRootLaunched (agent-config.ts writes it at launch), read under the probe's own root. */
function launchedProjectsRoot(name: string, projectRootOverride?: string): string | null {
  try {
    const v = JSON.parse(readFileSync(join(projectRootOverride ?? PROJECT_ROOT, 'agents', name, 'agent-config.json'), 'utf-8')).projectsRootLaunched
    return typeof v === 'string' && v !== '' ? v : null
  } catch { return null }
}

/** Compared resolved, as the launcher records it (channel-continue-policy.ts resolvedProjectsRoot). */
function resolvedPath(p: string): string {
  try { return realpathSync(p) } catch { return p }
}
