import { homedir } from 'node:os'
import { CLAUDE_CONFIG_DIR_ALLOWED, expandAndValidateConfigDir, hasParentTraversal } from './config-dir-path.js'
import { alertChatFormatError, alertChatProviderOf, OWNER_ALERT_CHAT_KEY, OWNER_ALERT_CC_KEY } from './alert-chat-format.js'
import { readEnvFile } from './env.js'
// Single source of truth for settings the dashboard's "Beallitasok" page can
// show and edit. Each entry describes one .env-backed config key: its type
// (drives the input widget + validation), default, human description, the
// module it belongs to (drives UI grouping), whether it is secret (drives
// API redaction), and whether changing it needs a process restart to take
// effect (drives the UI warning badge).
//
// v1 scope is intentionally narrow: the 9 Kanban WIP keys. Extending this
// array is how a future setting becomes editable from the UI -- no route or
// frontend change needed beyond what already reads the registry.

// The model a fresh install runs when DEFAULT_AGENT_MODEL is unset. Kept here
// (a zero-import module) so the registry default and the boot-time constant in
// config.ts cannot drift apart -- bumping the distribution default is a
// one-line change in exactly one place.
// MAINMODEL806 (Szabi: "everything on Opus 5"): the default for the OTHER
// agents and the background-worker sessions -- AND, via resolve_main_model's
// fallback (channels.sh), the effective default for the MAIN agent on any
// install whose settings.json has no model. So this value is INHERITED by NEW
// agents and by existing model-less installs; it is not a mere worker knob.
// It is ALSO, via model-suggest.ts's TOP_TIER_MODEL, the ceiling the "which
// model should this agent run" advisor recommends -- that reuse is
// deliberate (see model-suggest.ts's MODELSUGGEST807 comment), which means
// this constant must be bumped every time a strictly-better/cheaper tier
// ships, or the advisor starts recommending a regression.
// The [1m] suffix is DELIBERATE, and the real reason is that inheritance, not
// continuity: a new agent is as long-lived as the current fleet (all of whom
// run explicit [1m]), and a narrower window would reproduce the context-guard
// restarts we measured. (The prior worker default happening to be [1m] only
// proves precedent, not need -- do not read it as "it was always this".) It
// matches the main agent's template value, so the two do not quietly diverge.
// resolveModelId passes the [1m] id through unchanged (measured), exactly as
// the CLI already handles the 4.8[1m] default. The valueSet below carries BOTH
// claude-opus-5 and claude-opus-5[1m] so an operator can still pick the
// non-1M form.
// MODELSUGGEST923 (measured 2026-09-26): OPUS55SELECTOR922 (#1492, 2026-09-23)
// added claude-opus-5-5[1m] to the picker's valueSet but never bumped THIS
// constant, so model-suggest.ts kept recommending the older claude-opus-5[1m]
// as an "upgrade" over agents already running claude-opus-5-5[1m] -- a real
// regression suggestion, live on 5 of 5 fleet agents including two already on
// 5.5. The picker already offers 5.5, so the ceiling must follow. This is the
// exact drift class MODELSUGGEST807 already fixed once (for the 4.8->5
// transition); it recurred because that fix anchored the ceiling to this
// constant instead of to "whatever the newest tier is", and nothing bumps
// this constant automatically when a new tier ships.
// OPUS56SELECTOR1221 (owner decision 2026-12-21): the default moves to Opus 5.6.
export const DISTRIBUTION_DEFAULT_AGENT_MODEL = 'claude-opus-5-6[1m]'

// DEFAULTCLIGUARD927: the tier a MODEL-LESS launch falls back to when the
// installed Claude Code CLI is measured (claude-cli-support.ts) not to launch
// DISTRIBUTION_DEFAULT_AGENT_MODEL. The default above reaches every existing
// model-less install on a plain code update, and nothing else on that launch
// path checks the CLI: an AVX-less host is pinned to CLI 2.1.112 (CLAUDE_PIN
// in channels.sh / install-linux.sh / fix-avx.sh; 2.1.110 before #1494), DISABLE_AUTOUPDATER keeps
// any older CLI where it is, and on such a CLI claude-opus-5-5 answers every
// prompt with 400 unrecognized_model -- the session comes up and goes silent.
// This must be a model the OLDEST pinned CLI launches (a test pins that), and
// it moves one tier up whenever the default does. Explicit operator values
// (MAIN_AGENT_MODEL, a settings.json model, an agent's own model, a configured
// DEFAULT_AGENT_MODEL) are never replaced by it.
export const DISTRIBUTION_DEFAULT_FALLBACK_MODEL = 'claude-opus-5[1m]'

export type SettingType = 'int' | 'string' | 'color' | 'boolean'

export interface SettingDefinition {
  key: string
  type: SettingType
  default: string | number
  description: string
  module: string
  secret: boolean
  requiresRestart: boolean
  /** Optional fixed set of allowed values (enum-style settings). */
  valueSet?: string[]
  /** Inclusive bounds, only meaningful for type 'int'. */
  min?: number
  max?: number
  /**
   * Optional extra check for a 'string' value: returns an error message, or
   * null when the value is acceptable. Runs on every write through
   * validateSettingValue (SECSZIVEK1007).
   */
  validate?: (value: string) => string | null
  /**
   * Optional: does changing `oldValue` to `newValue` LOOSEN a security control? When it does, the
   * settings route refuses the change from a fleet-token caller (the shared Bearer every agent
   * holds) and accepts it only from an owner session or a full-scope device key; tightening stays
   * open to everyone. The token cannot tell the owner from an agent, so without this an agent the
   * control constrains could switch it off for itself (BASHSANDBOX1022 security review).
   */
  loosens?: (oldValue: string, newValue: string) => boolean
  /**
   * Optional: the key is OVERRIDES-ONLY (ENVRELAXGATE1104 step 2). Its value comes from the owner's override, else
   * the registry default; a `.env` line counts only when it TIGHTENS (`loosens(default, envValue)` is false). The
   * `.env` is a file a process can write without the dashboard's owner check, so it must never loosen a control.
   * Every key with `loosens`, and every `module: 'security'` key, is overrides-only without this flag (isOverridesOnly).
   */
  overridesOnly?: boolean
  /**
   * Optional: an overrides-only key whose `.env` line stays in effect all the same, because a consumer released
   * before the key entered the registry reads it (ROOT_CLAUDEMD_EXCLUDE_AGENTS). The settings layer then reports the
   * line as what it is, the 'env' source, and never as ignored (#2996 review B1).
   */
  envStillApplies?: boolean
  /**
   * Optional (NETTARGETENV1104): ANY change of this key through the Settings route needs the owner (an owner session or
   * a full-scope device key), not the shared fleet token. Unlike `loosens` it does NOT make the key overrides-only: its
   * .env line keeps working. For keys that choose a TARGET (where the token, a prompt or memory text is sent) and whose
   * .env form is documented and used by remote installs.
   */
  ownerGated?: boolean
  /**
   * Optional (QUOTANOTICE1126): the key is a NETWORK TARGET (NETTARGETENV1104): its origin is recorded and a change is
   * told to the owner (src/net-target-notice.ts). Before this flag the notice took every `ownerGated` key as a target;
   * an owner-gated switch or number (QUOTA_NOTICE ...) is no target, so the two are named apart.
   */
  netTarget?: boolean
}

// ENVRELAXGATE1104 step 2: the keys whose `.env` value may only tighten. A `loosens` function marks a security
// control, and the `security` module holds them by definition; the explicit flag covers a control with no loosens.
export function isOverridesOnly(def: SettingDefinition): boolean {
  return def.overridesOnly === true || typeof def.loosens === 'function' || def.module === 'security'
}

// Does this `.env` value count for an overrides-only key? Only when it does not loosen the registry default. A key
// with no `loosens` function cannot tell a tightening from a loosening, so its `.env` value never counts.
export function envValueTightens(def: SettingDefinition, envValue: string): boolean {
  if (typeof def.loosens !== 'function') return false
  return !def.loosens(String(def.default), envValue)
}

// Pure parse rule for STORE_WATCH_EXCLUDE. Entries are trimmed; an entry is dropped (never read generously) when it is
// empty, '.', '..', or contains '/', '\\' or a NUL character.
export function parseStoreWatchExclude(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(s => s !== '' && s !== '.' && s !== '..' && !/[\/\\\0]/.test(s))
  )
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/
// A Discord id, exactly as the Discord overlay's parseChannelPolicy accepts it (marveen-ext.ts SNOWFLAKE_ID).
const DISCORD_SNOWFLAKE_RE = /^[0-9]{15,20}$/
// DISCORD_CHANNEL_POLICY's on/off keys per channel, as the overlay's parseChannelPolicy reads them.
const DISCORD_CHANNEL_POLICY_FLAGS = ['history', 'autoThread']

// True for an absolute http(s) URL, e.g. "https://marveen.example.com" or "http://localhost:3420/prefix". A value with
// no scheme ("marveen", "localhost:3420"), another scheme or any whitespace is not one: such a value, glued in front
// of "/api/...", gives a relative path or a split word instead of an address. Exported for resolveDashboardOrigin
// (agent-scaffold.ts), so the check on save and the check on use are the same one.
export function isAbsoluteHttpUrl(v: string): boolean {
  // The host must follow "//" at once: new URL() alone reads "https:///api" as the host "api".
  if (!/^https?:\/\/[^/?#]/i.test(v) || /\s/.test(v)) return false
  try {
    return new URL(v).hostname !== ''
  } catch {
    return false
  }
}

// A '' (unset) or an absolute http(s) URL: the two keys the agents' dashboard origin is resolved from.
function validAbsoluteHttpUrlOrEmpty(v: string): string | null {
  return v.trim() === '' || isAbsoluteHttpUrl(v)
    ? null
    : 'Üres érték vagy teljes http(s) URL szükséges, sémával együtt (pl. https://marveen.example.com vagy http://localhost:3420).'
}

/**
 * GSETTINGGROMZO1220: a Google Drive folder ID, the very shape the calendar gate takes as OWNER_DRIVE_FOLDER
 * (scripts/hooks/calendar-invite-gate.py FOLDER_ID_RX, matched in full after a strip; a parity test pins the two).
 * A value of any other shape would be saved and then silently ignored by the gate.
 */
export const DRIVE_FOLDER_ID_RX = /^[A-Za-z0-9_-]{10,100}$/

// A '' (unset) or a Drive folder ID (the part of the folder URL after /folders/).
function validDriveFolderIdOrEmpty(v: string): string | null {
  const s = v.trim()
  return s === '' || DRIVE_FOLDER_ID_RX.test(s)
    ? null
    : 'Üres érték vagy Google Drive mappa-ID szükséges (a mappa-URL /folders/ utáni része: 10-100 betű, szám, _ vagy -).'
}

// A '' (use the default) or a number in [0, 1], e.g. a cosine-similarity threshold.
function validUnitFraction(v: string): string | null {
  const t = v.trim()
  if (t === '') return null
  const n = Number(t)
  return Number.isFinite(n) && n >= 0 && n <= 1 ? null : '0 és 1 közötti szám szükséges (pl. 0.1).'
}

// A '' (nobody) or a comma-separated list of agent names, e.g. "pm,reviewer".
// Exported for the sub-agent rotation stage (claude-plan-subagent-rotation.ts), which puts a name into a heartbeat line.
export const AGENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,49}$/

/** AGENT_DISALLOWED_TOOLS may only name these: built-in tools whose schema rides in every call and that no fleet
 *  workflow depends on. A closed list, so the shared token cannot take Bash or Edit away from an agent.
 *  scripts/main-extra-plugins-settings.sh repeats it for the main agent's launch (a test pins the two). */
export const DISABLEABLE_TOOLS = ['Artifact', 'Workflow', 'SendFeedback', 'ReportFindings', 'ScheduleWakeup'] as const

/** The AGENT_DISALLOWED_TOOLS entries that are on DISABLEABLE_TOOLS, in order, without repeats. */
export function disallowedToolList(v: string): string[] {
  return [...new Set(v.split(/[\s,]+/).filter((t) => (DISABLEABLE_TOOLS as readonly string[]).includes(t)))]
}
/** SKILL_LISTING_BUDGET_FRACTION as a number in (0, 1], or null when it is empty or not one. */
export function skillListingBudgetFraction(v: string): number | null {
  const t = v.trim()
  if (!/^\d*\.?\d+$/.test(t)) return null
  const n = Number(t)
  return n > 0 && n <= 1 ? n : null
}
// What Claude Code accepts: 2.1.110 `/effort [low|medium|high|max|auto]` (`xhigh` not there, fails silently);
// 2.1.354 `low|medium|high|xhigh|max` (measured in the binary, 2026-12-21).
// Lives here (a leaf module) so the registry can validate AGENT_EFFORT_LEVEL; main-model.ts re-exports it.
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

/** AGENT_EFFORT_LEVEL as name -> level ('*' = every agent; a bare level is '*'), or null when it is not valid. */
function agentEffortLevelMap(v: string): Map<string, string> | null {
  const t = v.trim()
  const isLevel = (l: string) => (EFFORT_LEVELS as readonly string[]).includes(l)
  if (t === '') return new Map()
  if (isLevel(t)) return new Map([['*', t]])
  const map = new Map<string, string>()
  for (const part of t.split(',')) {
    const [name, level, extra] = part.split('=').map((s) => s.trim())
    if (extra !== undefined || !name || !(name === '*' || AGENT_NAME_RE.test(name)) || !isLevel(level ?? '')) return null
    map.set(name, level)
  }
  return map
}

/** The effort level AGENT_EFFORT_LEVEL gives this agent (an explicit name beats '*'), or null: empty, invalid, or not covered. */
export function effortLevelFor(settingValue: string, agentName: string): string | null {
  const map = agentEffortLevelMap(settingValue)
  return map?.get(agentName) ?? map?.get('*') ?? null
}
/** The level of an explicit name=<level> pair only: a bare level and '*' do not reach this name. */
export function explicitEffortLevelFor(settingValue: string, name: string): string | null {
  return agentEffortLevelMap(settingValue)?.get(name) ?? null
}
function validAgentNameList(v: string): string | null {
  const t = v.trim()
  if (t === '') return null
  return t.split(',').every((n) => AGENT_NAME_RE.test(n.trim()))
    ? null
    : 'Ügynöknevek vesszővel elválasztva (pl. pm vagy pm,reviewer).'
}

function validKeepAlive(v: string): string | null {
  const t = v.trim()
  if (t === '') return null
  if (/^-?\d+$/.test(t)) return Number.isSafeInteger(Number(t)) ? null : 'Túl nagy szám.'
  return /^-?(\d+(\.\d+)?(ns|us|µs|ms|s|m|h))+$/.test(t) ? null : 'Egész szám (másodperc) vagy időtartam szükséges, pl. 30m, 1h, -1.'
}

// CLI_INVENTORY_DIRS: comma-separated folders the CLI inventory reads, each
// holding one tool per subfolder (the Printing Press library layout). Each item
// is an absolute or ~/ path from the config-dir character set, without a '..'
// segment. '' (the default) is the empty list: the inventory is off, because it
// starts the binaries it finds, so the owner turns it on by naming a folder they
// trust. Returns the list, or null when an item is invalid. Shared by the
// validator and the inventory route.
const CLI_INVENTORY_MAX_DIRS = 16
const CLI_INVENTORY_MAX_DIR_LENGTH = 512
export function parseCliInventoryDirs(raw: string): string[] | null {
  const dirs = raw.split(',').map((d) => d.trim()).filter((d) => d !== '')
  if (dirs.length > CLI_INVENTORY_MAX_DIRS) return null
  for (const d of dirs) {
    const rooted = d.startsWith('/') || d.startsWith('~/')
    if (!rooted || d.length > CLI_INVENTORY_MAX_DIR_LENGTH || !CLAUDE_CONFIG_DIR_ALLOWED.test(d) || hasParentTraversal(d)) return null
  }
  return [...new Set(dirs)]
}

function validCliInventoryDirs(v: string): string | null {
  return parseCliInventoryDirs(v) ? null : 'Vesszővel elválasztott abszolút vagy ~/ kezdetű mappák kellenek (pl. ~/printing-press/library), legfeljebb 16, szóköz és .. nélkül.'
}

// OSS_INVENTORY_NOTES_DIRS: comma-separated folder names under each agent
// folder that hold research notes. Each name is one plain directory (no path
// separator, not '.' or '..'); '' means the default. Returns the list, or null
// when any name is invalid. Shared by the validator and the inventory route.
export const OSS_INVENTORY_DEFAULT_NOTES_DIRS = 'research'
export function parseOssNotesDirs(raw: string): string[] | null {
  const names = raw.split(',').map((n) => n.trim()).filter((n) => n !== '')
  if (names.length === 0) return OSS_INVENTORY_DEFAULT_NOTES_DIRS.split(',')
  for (const n of names) {
    if (n === '.' || n === '..' || n.includes('/') || n.includes('\\') || n.length > 64 || n.startsWith('-')) return null
  }
  return [...new Set(names)]
}

function validOssNotesDirs(v: string): string | null {
  return parseOssNotesDirs(v) ? null : 'Vesszővel elválasztott mappanevek kellenek (pl. research,kutatas), útvonal-elválasztó és .. nélkül.'
}

// OSS_INVENTORY_OWN_OWNERS: comma-separated repository owner names for the
// open-source inventory. Clones the scan reaches that have a readable http(s)
// or ssh origin are listed unless their origin owner name is in
// OSS_INVENTORY_OWN_OWNERS; what the scan does not look inside is listed in
// scripts/opensource-inventory.py ("Git clones"). The owner name is the first
// path segment of the clone's own origin URL, matched on any host (the host is
// not compared); a fork of third-party code kept under such an owner is
// matched too. Ownership is not inferred from the installation's remotes.
// Returns the list (lower case, deduplicated), or null when a name is invalid.
const OSS_OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/
export function parseOssOwnOwners(raw: string): string[] | null {
  const names = raw.split(',').map((n) => n.trim()).filter((n) => n !== '')
  for (const n of names) {
    if (!OSS_OWNER_RE.test(n)) return null
  }
  return [...new Set(names.map((n) => n.toLowerCase()))]
}

function validOssOwnOwners(v: string): string | null {
  return parseOssOwnOwners(v) ? null : 'Vesszővel elválasztott fióknevek kellenek (pl. sajat-nev,sajat-ceg), útvonal és szóköz nélkül.'
}

function validFusionWeight(v: string): string | null {
  const t = v.trim()
  if (t === '') return null
  const n = Number(t)
  return Number.isFinite(n) && n >= 0 && n <= 10 ? null : '0 és 10 közötti szám szükséges (pl. 0.5).'
}

// The Claude models an agent / worker setting may pick. Shared by DEFAULT_AGENT_MODEL and
// MARVEEN_WORKER_MODEL_FAST so the two pickers can never drift apart (WORKERMODELFAST1109).
export const AGENT_MODEL_CHOICES: readonly string[] = [
  // Opus 5.5: ONLY the 1M variant is offered (owner decision 2026-09-23, Marveen 28541).
  // Opus 5.6: ONLY the 1M variant, as for 5.5 (OPUS56SELECTOR1221).
  'claude-opus-5-6[1m]',
  'claude-opus-5-5[1m]',
  'claude-opus-5',
  'claude-opus-5[1m]',
  'claude-sonnet-5-6',
  'claude-sonnet-5-5',
  'claude-sonnet-5',
  'claude-fable-5',
  'claude-fable-5-1',
  'claude-fable-5-2',
  'claude-opus-4-8[1m]',
  'claude-haiku-5-5',
  'claude-haiku-4-5',
  // Legacy dated id: existing settings and agent packages may still carry it, so it stays accepted.
  'claude-haiku-4-5-20251001',
]

export const SETTINGS_REGISTRY: SettingDefinition[] = [
  {
    key: 'KANBAN_WIP_PLANNED',
    type: 'int',
    default: 0,
    min: 0,
    max: 100,
    description: 'A "planned" oszlop WIP-limitje (max. kártyaszám). 0 = korlátlan.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_WIP_IN_PROGRESS',
    type: 'int',
    default: 0,
    min: 0,
    max: 100,
    description: 'Az "in_progress" oszlop WIP-limitje (max. kártyaszám). 0 = korlátlan.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_WIP_TESTING',
    type: 'int',
    default: 0,
    min: 0,
    max: 100,
    description: 'A "testing" oszlop WIP-limitje (max. kártyaszám). 0 = korlátlan.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_WIP_WAITING',
    type: 'int',
    default: 0,
    min: 0,
    max: 100,
    description: 'A "waiting" oszlop WIP-limitje (max. kártyaszám). 0 = korlátlan.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_WIP_DONE',
    type: 'int',
    default: 0,
    min: 0,
    max: 100,
    description: 'A "done" oszlop WIP-limitje (max. kártyaszám). 0 = korlátlan.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_WIP_WARN_PCT',
    type: 'int',
    default: 80,
    min: 1,
    max: 100,
    description: 'Kihasználtsági százalék, amely felett a WIP-badge sárgára vált. 0 nem értelmes (azonnali figyelmeztetés), ezért tiltott.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_WIP_OK_COLOR',
    type: 'color',
    default: '#6b7280',
    description: 'A WIP-badge színe, amikor az oszlop kihasználtsága a figyelmeztetési küszöb alatt van.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_WIP_WARN_COLOR',
    type: 'color',
    default: '#c9a000',
    description: 'A WIP-badge színe a figyelmeztetési küszöb (WARN_PCT) felett, limit előtt.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_WIP_FULL_COLOR',
    type: 'color',
    default: '#d46b00',
    description: 'A WIP-badge színe, amikor az oszlop pontosan a limiten áll.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_WIP_OVER_COLOR',
    type: 'color',
    default: '#c53030',
    description: 'A WIP-badge színe, amikor az oszlop túllépte a limitet.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  // --- Kanban archiving (hot-reload via settings-store) ---
  {
    key: 'KANBAN_ARCHIVE_DONE_DAYS',
    type: 'int',
    default: 30,
    min: 1,
    max: 365,
    description: 'Ennyi napnál régebbi "done" kártyák automatikusan archiválódnak. Az óránként futó kanban-archiváló runner végzi (nem a lekérdezés).',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_ARCHIVED_MAX_ROWS',
    type: 'int',
    default: 500,
    min: 10,
    max: 5000,
    description: 'Az archivált kártya-nézetben egyszerre megjelenített kártyák maximális száma.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  // --- Kanban dispatch skip list (opt-in, hot-reload via settings-store) ---
  {
    key: 'KANBAN_DISPATCH_SKIP_AGENTS',
    type: 'string',
    default: '',
    description: 'Ügynökök, akiket a kártya in_progress-be húzása nem ébreszt fel, vesszővel elválasztva. Ez olyan ügynöknek való, aki maga osztja tovább a munkát, vagy akinek a feladatát más kézbesíti. Üres = mindenki ébred, mint eddig.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
    validate: (v) => validAgentNameList(v),
  },
  // --- Kanban claim lock (opt-in, hot-reload via settings-store) ---
  {
    key: 'KANBAN_CLAIM_LOCK',
    type: 'boolean',
    default: '0',
    description: 'Kártya-foglalás (claim lock). Bekapcsolva a POST /api/kanban/:id/claim és /release végpont atomi foglalást ad: egy kártyát egyszerre egy ügynök foglalhat, a második 409-et kap. Kikapcsolva (alapértelmezés) a két végpont 404-et ad (reason: claim_lock_disabled), és semmi nem kéri, hogy az ügynök foglaljon, mielőtt dolgozik. A függőség-alapú feloldás és a done-bizonyíték figyelmeztetés ettől független.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  // --- Kanban aging thresholds and colours (hot-reload via settings-store) ---
  {
    key: 'KANBAN_AGING_WARN_H',
    type: 'int',
    default: 24,
    min: 1,
    max: 8760,
    description: 'Ennyi óra inaktivitás után jelenik meg az első (sárga) aging-jelzés a kártyán.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_AGING_CAUTION_H',
    type: 'int',
    default: 72,
    min: 1,
    max: 8760,
    description: 'Ennyi óra inaktivitás után vált narancssárgára az aging-jelzés.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_AGING_CRITICAL_H',
    type: 'int',
    default: 168,
    min: 1,
    max: 8760,
    description: 'Ennyi óra inaktivitás után vált pirosra (kritikus) az aging-jelzés.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_AGING_WARN_COLOR',
    type: 'color',
    default: '#c9a000',
    description: 'Az aging-badge színe a figyelmeztetési küszöbnél (warn).',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_AGING_CAUTION_COLOR',
    type: 'color',
    default: '#d46b00',
    description: 'Az aging-badge színe az óvatossági küszöbnél (caution).',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_AGING_CRITICAL_COLOR',
    type: 'color',
    default: '#c53030',
    description: 'Az aging-badge színe a kritikus küszöbnél.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  // --- Kanban swimlanes (hot-reload via settings-store) ---
  {
    key: 'KANBAN_SWIMLANE_DEFAULT_GROUP',
    type: 'string',
    default: 'none',
    valueSet: ['none', 'assignee', 'priority'],
    description: 'A tábla alapértelmezett csoportosítása betöltéskor. none = lapos nézet.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_SWIMLANE_SEPARATOR_COLOR',
    type: 'color',
    default: '#374151',
    description: 'Az swimlane-elválasztó fejléc háttérszíne.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  // --- System module (requiresRestart -- read at process init) ---
  {
    key: 'DASHBOARD_PUBLIC_URL',
    type: 'string',
    default: '',
    description: 'A dashboard nyilvánosan elérhető URL-je (pl. https://marveen.example.com). Üres = nincs CORS whitelist bővítés.',
    module: 'system',
    secret: false,
    requiresRestart: true,
    validate: validAbsoluteHttpUrlOrEmpty,
    // NETTARGETENV1104: a network target (where the token, a prompt or memory text goes): owner-gated on the route.
    ownerGated: true,
    netTarget: true,
  },
  {
    key: 'AGENT_API_ORIGIN',
    type: 'string',
    default: '',
    description: 'Az a cím, amin az ÜGYNÖKÖK érik el a dashboard API-ját onnan, ahol futnak (pl. http://localhost:3420 egy gépes telepítésnél, vagy egy belső szolgáltatás-név k8s-en). Üres = a régi viselkedés: DASHBOARD_PUBLIC_URL, annak hiányában localhost. Ez NEM a böngészőnek szóló publikus cím.',
    module: 'system',
    secret: false,
    requiresRestart: true,
    validate: validAbsoluteHttpUrlOrEmpty,
    // NETTARGETENV1104: a network target (where the token, a prompt or memory text goes): owner-gated on the route.
    ownerGated: true,
    netTarget: true,
  },
  {
    key: 'FLEET_PYTHON_VENV',
    type: 'string',
    default: '',
    description: 'A flotta közös Python venv mappája, abszolút útvonal (kezdő ~ = home; relatív útvonal nem érvényes). Ha a <mappa>/bin létezik, minden ügynök indítási PATH-jának elejére kerül, így a skillek sima python3 hívása és a venv CLI-jei (markitdown stb.) a venv-ből jönnek. Nincs beállítva (alapértelmezés) vagy nem létező mappa = kikapcsolva. Az itt üresen hagyott mező NEM kapcsolja ki a .env-ben megadott értéket: kikapcsoláshoz a .env-ből kell törölni, vagy itt nem létező mappát megadni (pl. /nonexistent).',
    module: 'system',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'MEMORY_CONTENT_FILTER_STRICT_COMMANDS',
    type: 'boolean',
    default: '0',
    description: 'A memória-tartalomszűrő szigorú parancs-szintaxis csoportja (curl http(s), bash -c, eval(, exec(, import subprocess, rm -rf). Alapértelmezés: kikapcsolva, a szűrő csak injekciós fordulatokat utasít el. Bekapcsolva ezek a minták is 400-at adnak a memória POST/PUT/PATCH-en. Ára: a parancsot csak IDÉZŐ szöveget (pl. biztonsági dokumentációt) is elutasítja. Akkor érdemes, ha a tárolt emlékeket olyan ügynök olvassa vissza, amelyen nincs bekötve a destructive-gate hook. A módosítás a dashboard újraindításakor lép életbe.',
    module: 'system',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'CLI_INVENTORY_DIRS',
    type: 'string',
    default: '',
    description: 'A CLI-nyilvántartás (Kapcsolatok > CLI oldal) ezekben a mappákban keresi az eszközöket, almappánként egyet (a Printing Press könyvtár elrendezése): vesszővel elválasztott abszolút vagy ~/ kezdetű útvonalak, pl. ~/printing-press/library. Üres (alapállapot) = a nyilvántartás ki van kapcsolva, semmi nem fut. A leltár az itt talált *-pp-cli fájlokat a dashboard jogával ELINDÍTJA (csak leíró hívás: agent-context vagy --help, időkorláttal, tisztított környezettel), ezért csak olyan mappát adj meg, amelynek a binárisaiban megbízol. A futást (frissítés, elavult leltár újragenerálása) a gazda dashboard-munkamenete indítja (INTERNAL_APPROVALS=log mellett a fő ügynök saját munkamenete is), más hívó a mentett leltárt kapja. Csak a gazda állíthatja (dashboard-belépéssel), a közös ügynök-token nem, és a .env-ben álló érték nem érvényesül: aki ezt átírja, az dönti el, mit futtat a dashboard. A következő leltár-frissítéskor érvényes, a kikapcsolás azonnal.',
    module: 'system',
    secret: false,
    requiresRestart: false,
    validate: validCliInventoryDirs,
    // This key chooses which binaries the dashboard process STARTS with its own rights, outside the agent hooks'
    // gates. Any change is treated as loosening (the OWNER_DRIVE_FOLDER form): through the Settings route only the
    // owner may set or reset it (the shared fleet token gets 403), and the key is overrides-only, so a .env line
    // that differs from the default never counts (ENVRELAXGATE1104). Not ownerGated: that flag keeps the .env line
    // working, which is exactly what must not happen here.
    loosens: (oldValue: string, newValue: string) => oldValue.trim() !== newValue.trim(),
  },
  {
    key: 'OSS_INVENTORY_NOTES_DIRS',
    type: 'string',
    default: OSS_INVENTORY_DEFAULT_NOTES_DIRS,
    description: 'Az átvett nyílt forrású projektek leltára (Kapcsolatok oldal) ezekből a mappákból olvassa az ügynökök kutatási jegyzeteit (csillagszám, mért előtte/utána hatás): vesszővel elválasztott mappanevek az ügynök mappáján belül, pl. research,kutatas. Üres = research. A következő leltár-frissítéskor érvényes.',
    module: 'system',
    secret: false,
    requiresRestart: false,
    validate: validOssNotesDirs,
  },
  {
    key: 'OSS_INVENTORY_OWN_OWNERS',
    type: 'string',
    default: '',
    description: 'Repó-tulajdonosnevek az átvett nyílt forrású projektek leltárához (Kapcsolatok oldal), vesszővel elválasztva, pl. a saját fiók(ok). A bejárás által elért, olvasható http(s)- vagy ssh-originű klónok a listán vannak, hacsak az origin-tulajdonosnevük nem szerepel az OSS_INVENTORY_OWN_OWNERS beállításban. A bejárás nem néz bele másik klónba, node_modules-ba, gyorsítótárakba, virtuális környezetekbe, kicsomagolt vendor-csomagokba és szimbolikus linkkel bekötött mappákba. A név a klón saját origin-címének első útvonal-tagja, bármelyik hoszton (a hosztot nem nézi); az egyező klónt megszámolja, nem listázza, egy ilyen tulajdonosnál tartott, harmadik féltől származó forkot is. A tulajdonjogot nem a telepítés remote-jaiból következteti ki. Az olvasható http(s)- vagy ssh-origin nélküli klónt megszámolja, nem listázza. A következő leltár-frissítéskor érvényes.',
    module: 'system',
    secret: false,
    requiresRestart: false,
    validate: validOssOwnOwners,
  },
  {
    key: 'OLLAMA_URL',
    type: 'string',
    default: 'http://localhost:11434',
    description: 'Az Ollama API alap-URL-je. Memória-embedding és modell-javaslat ezt használja.',
    module: 'system',
    secret: false,
    requiresRestart: true,
    // NETTARGETENV1104: a network target (where the token, a prompt or memory text goes): owner-gated on the route.
    ownerGated: true,
    netTarget: true,
  },
  {
    key: 'EMBED_URL',
    type: 'string',
    default: '',
    description: 'Az embedding-hívások Ollama alap-URL-je. Üres = az OLLAMA_URL-t használja. Külön kulcs, mert az OLLAMA_URL-t négy másik hívó a natív ollama API-ra használja, és az ágensek ANTHROPIC_BASE_URL-je is abból jön.',
    module: 'system',
    secret: false,
    requiresRestart: true,
    // NETTARGETENV1104: a network target (where the token, a prompt or memory text goes): owner-gated on the route.
    ownerGated: true,
    netTarget: true,
  },
  {
    key: 'EMBED_MODEL',
    type: 'string',
    default: 'nomic-embed-text',
    description: 'A memória-embedding modellje. Váltás után MINDEN emléket újra kell embeddelni: a különböző dimenziójú vektorok nem összehasonlíthatók.',
    module: 'system',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'EMBED_DIMS',
    type: 'int',
    default: 0,
    min: 0,
    max: 8192,
    description: 'Matryoshka-csonkolás: a natív vektor első N eleme (a koszinusz újranormalizál). 0 = nincs csonkolás. Csak CSÖKKENTHET, rövidebb vektort nem told fel.',
    module: 'system',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'AGENT_LOCAL_BASE_URL',
    type: 'string',
    default: '',
    description: 'A lokál modellen futó ágensek ANTHROPIC_BASE_URL-je. Üres = az OLLAMA_URL-t használja. Külön kulcs, mert az OLLAMA_URL-t másik négy hívó a natív ollama API-ra (/api/tags, /api/generate) használja, amit egy Anthropic-kompatibilis proxy nem szolgál ki.',
    module: 'system',
    secret: false,
    requiresRestart: true,
    // NETTARGETENV1104: a network target (where the token, a prompt or memory text goes): owner-gated on the route.
    ownerGated: true,
    netTarget: true,
  },
  {
    key: 'MEMORY_VECTOR_MIN_MARGIN',
    type: 'string',
    default: '0.1',
    description: 'Memória-keresés (hybrid), a vektor-ág küszöbe: egy csak vektor alapján talált emlék akkor marad a válaszban, ha a hasonlósága legalább ennyivel a lekérdezés medián-hasonlósága fölött van. 0 és 1 közötti szám, üres = 0.1. A 0.1 a nomic-embed-text modellen kalibrált érték; más EMBED_MODEL-nél újra kell mérni.',
    module: 'system',
    secret: false,
    requiresRestart: false,
    validate: (v) => validUnitFraction(v),
  },
  {
    key: 'MEMORY_VECTOR_BASELINE_MIN_ROWS',
    type: 'int',
    default: 10,
    min: 1,
    max: 100000,
    description: 'Memória-keresés (hybrid): ennyi pontozott emlék alatt (az ágens- és tier-szűrés UTÁN számolva) a medián helyett az abszolút küszöb (MEMORY_VECTOR_SMALL_CORPUS_MIN_SIMILARITY) érvényes.',
    module: 'system',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'MEMORY_VECTOR_SMALL_CORPUS_MIN_SIMILARITY',
    type: 'string',
    default: '0.72',
    description: 'Memória-keresés (hybrid), kis korpusz: a csak vektor alapján talált emlék minimális koszinusz-hasonlósága, ha kevesebb emlék van, mint a MEMORY_VECTOR_BASELINE_MIN_ROWS. 0 és 1 közötti szám, üres = 0.72. A nomic-embed-text modellen kalibrált érték; más EMBED_MODEL-nél újra kell mérni.',
    module: 'system',
    secret: false,
    requiresRestart: false,
    validate: (v) => validUnitFraction(v),
  },
  {
    key: 'EMBED_QUERY_PREFIX',
    type: 'string',
    default: '',
    description: 'A memória-keresés LEKÉRDEZÉSE elé fűzött szöveg az embedding előtt. Üres = nincs előtag (a korábbi viselkedés). Egyes modellek így tanultak, és előtag nélkül gyengébben keresnek. Pl. nomic-embed-text v2: "search_query: "; qwen3-embedding: "Instruct: <egymondatos feladatleírás>\\nQuery:" (a modellkártya Transformers-példája; a TEI-példája a "Query:" után szóközt tesz). A \\n az értékben sortörést jelent; a záró szóköz számít. Az EMBED_DOCUMENT_PREFIX-szel együtt állítandó; váltás után az emlékeket újra kell embeddelni (az embedding oszlop NULL-ra állítása után a POST /api/memories/backfill újraszámolja).',
    module: 'system',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'EMBED_DOCUMENT_PREFIX',
    type: 'string',
    default: '',
    description: 'A tárolt EMLÉK szövege elé fűzött szöveg az embedding előtt. Üres = nincs előtag (a korábbi viselkedés). Pl. nomic-embed-text v2: "search_document: "; a qwen3-embedding a dokumentumot előtag nélkül várja. A \\n az értékben sortörést jelent; a záró szóköz számít. Váltás után az emlékeket újra kell embeddelni (az embedding oszlop NULL-ra állítása után a POST /api/memories/backfill újraszámolja): a régi és az új vektorok nem összehasonlíthatók.',
    module: 'system',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'EMBED_KEEP_ALIVE',
    type: 'string',
    default: '',
    description: 'Az embedding-kéréssel küldött Ollama keep_alive (pl. "30m", "-1" = mindig betöltve, "0" = minden kérés után kirakja). Üres = nem küldjük, az Ollama alapértéke érvényes. Megosztott GPU-n a hosszabb érték megspórolja a modell újratöltését keresésenként, cserébe a modell tovább foglalja a memóriát.',
    module: 'system',
    secret: false,
    requiresRestart: false,
    validate: (v) => validKeepAlive(v),
  },
  {
    key: 'EMBED_MAX_CHARS',
    type: 'int',
    default: 2000,
    min: 100,
    max: 100000,
    description: 'Egy embedding-hívásba küldött szöveg legfeljebb ennyi karakter (a hosszabb emléknek csak az eleje kerül a vektorba). Alapérték 2000. Csak GPU nélküli, lassú gépen érdemes csökkenteni: ott egy karakter kb. 40 ms, így a 2000 karakter túllépheti az időkorlátot (EMBED_TIMEOUT_SECONDS), és a félbehagyott hívások feltorlódnak. Váltás után nem kell újra embeddelni, a meglévő vektorok összehasonlíthatók maradnak.',
    module: 'system',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'EMBED_TIMEOUT_SECONDS',
    type: 'int',
    default: 90,
    min: 5,
    max: 3600,
    description: 'Egy embedding-hívás időkorlátja másodpercben. Alapérték 90. Ennyi után a hívást eldobjuk, és az emlék vektor nélkül marad (a memória-keresés addig csak kulcsszóval talál). Lassú gépen az EMBED_MAX_CHARS csökkentése a jobb első lépés: a hosszabb korlát nem gyorsít, az Ollama ugyanannyi ideig számol, csak tovább várunk rá.',
    module: 'system',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'MEMORY_RRF_FTS_WEIGHT',
    type: 'string',
    default: '1',
    description: 'Memória-keresés (hybrid): a kulcsszó-ág súlya a rangsor-fúzióban (RRF). 0 és 10 közötti szám, üres = 1. 0 = a kulcsszó-ág nem befolyásolja a sorrendet (a csak általa talált emlékek a lista végére kerülnek; a küszöb alatti vektor-találatot attól még bent tartja, ha a kulcsszó-ág is megtalálta).',
    module: 'system',
    secret: false,
    requiresRestart: false,
    validate: (v) => validFusionWeight(v),
  },
  {
    key: 'MEMORY_RRF_VECTOR_WEIGHT',
    type: 'string',
    default: '1',
    description: 'Memória-keresés (hybrid): a vektor-ág súlya a rangsor-fúzióban (RRF). 0 és 10 közötti szám, üres = 1. A két súly aránya számít: pl. MEMORY_RRF_FTS_WEIGHT=0.5 és MEMORY_RRF_VECTOR_WEIGHT=1 a vektor-ágat részesíti előnyben, ha a kulcsszó-ág laza (VAGY-os) találatai lerontják a jó vektor-találatokat. Legalább az egyik súly legyen pozitív: két 0-s súllyal minden pontszám 0.',
    module: 'system',
    secret: false,
    requiresRestart: false,
    validate: (v) => validFusionWeight(v),
  },
  {
    key: 'MEMORY_IMPORT_CATEGORIZE_MODEL',
    type: 'string',
    default: '',
    description: 'Memória-importkor ezzel az Ollama modellel sorolja be az emlékeket (hot/warm/cold/shared), pl. gemma3:4b. FELÜLBÍRÁLÁS: ha be van állítva, pontosan ez a modell fut, helyettesítés nincs. Üres = a telepített gemma4 felismerése; ha nincs gemma4 és nincs beállítás, minden emlék warm, modellhívás nélkül. 4 GB VRAM-on a gemma3:4b bevált; gondolkodó modell (pl. qwen3) nagyon lassú.',
    module: 'system',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'TELEGRAM_PROGRESS_MODE',
    type: 'string',
    default: 'indicator',
    valueSet: ['silent', 'indicator', 'verbose'],
    description: 'Mennyit lásson a tulajdonos Telegramon a munkából. silent = semmi; indicator = egy eltűnő "gondolkodom" üzenet élő token-számlálóval, ami a kör végén törlődik; verbose = ugyanez, plusz a gondolatmenet megmaradó üzenetekben. Ez a flotta alapértelmezése -- egy ügynök felülírhatja a store/progress-config.json-ban.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'DASHBOARD_LANG',
    type: 'string',
    default: 'hu',
    valueSet: ['hu', 'en'],
    description: 'A dashboard alapértelmezett megjelenítési nyelve (hu = magyar, en = angol). A böngészőben mentett preferencia (localStorage) felülírja.',
    module: 'system',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'OWNER_DRIVE_FOLDER',
    type: 'string',
    default: '',
    description: 'A flotta közös Google Drive mappájának ID-je (a mappa-URL /folders/ utáni része). A generált kolléga-asszisztensek ide írják az eredmény-fájlokat. Üres = a generált agent a tulajdonostól kéri el a mappát. Hot-reload: agent-generáláskor olvasódik, nem igényel újraindítást.',
    module: 'system',
    secret: false,
    requiresRestart: false,
    // Where the owner's deliverables go: any change re-routes them, so it is overrides-only and a .env line never
    // counts (ENVRELAXGATE1104 follow-up, Samu 68119).
    loosens: (oldValue: string, newValue: string) => oldValue.trim() !== newValue.trim(),
    validate: validDriveFolderIdOrEmpty,
  },
  // --- Heartbeat module (hot-reload via settings-store) ---
  {
    key: 'HEARTBEAT_START_HOUR',
    type: 'int',
    default: 9,
    min: 0,
    max: 22,
    description: 'A heartbeat aktív időablakának kezdete (helyi idő, 0-22). Előtte nem küld értesítést.',
    module: 'heartbeat',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'HEARTBEAT_END_HOUR',
    type: 'int',
    default: 23,
    min: 1,
    max: 24,
    description: 'A heartbeat aktív időablakának vége (helyi idő, 1-24). Ettől nem küld értesítést.',
    module: 'heartbeat',
    secret: false,
    requiresRestart: false,
  },
  {
    // Quota-gate tiers (src/quota-gate.ts). 0 keeps the gate exactly as it was.
    key: 'QUOTA_GATE_HARD_AT_PERCENT',
    type: 'int',
    default: 0,
    min: 0,
    max: 100,
    description: 'A kvóta-kapu kemény határa (%). 0 = ki: 85%-tól minden háttér-heartbeat áll, mint eddig. Beállítva (pl. 95): 85% és e határ között csak az essential: true jelölésű heartbeatek futnak, a határon és fölötte egy sem. 85 vagy annál kisebb érték mindenkire lejjebb hozza a vonalat (az essential sem fut). A task és command feladatokat nem érinti.',
    module: 'heartbeat',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'HEARTBEAT_AGENT_ENABLED',
    type: 'string',
    // OFF by default, matching config.ts: an unset key resolves to false there
    // (deliberate opt-in -- a fresh/upgrading install must not silently spawn a
    // sub-agent that reads the operator's calendar and database). The registry
    // previously advertised '1', so the settings UI showed the feature as
    // enabled while it never booted -- a silent mismatch that can hide for
    // months.
    default: '0',
    valueSet: ['0', '1'],
    description: 'Heartbeat sub-ágens engedélyezése. 1 = bekapcsolva (újraindítás után lép életbe). Alapértelmezés: kikapcsolva.',
    module: 'heartbeat',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'HEARTBEAT_CALENDAR_ACCOUNT',
    type: 'string',
    default: '',
    description: 'Google Calendar fiók neve/e-mailje a heartbeat naptár-összefoglalóhoz. Üresen hagyva a heartbeat nem kérdez le naptáreseményeket.',
    module: 'heartbeat',
    secret: false,
    // Consumed as a boot-time const (src/config.ts) -- a saved override takes
    // effect on the next restart, and the UI must say so.
    requiresRestart: true,
  },
  {
    key: 'HEARTBEAT_CALENDAR_ID',
    type: 'string',
    default: '',
    description: 'Google Calendar naptár-azonosítója a heartbeat összefoglalóhoz (pl. primary). Üresen hagyva a heartbeat nem kérdez le naptáreseményeket.',
    module: 'heartbeat',
    secret: false,
    // Boot-time const, see HEARTBEAT_CALENDAR_ACCOUNT above.
    requiresRestart: true,
  },
  {
    key: 'IDEA_BREAKDOWN_MAX_SUBTASKS',
    type: 'int',
    default: 10,
    min: 2,
    max: 20,
    description: 'Az "Kanbanra (AI)" ötlet-bontás során generált részfeladatok maximális száma.',
    module: 'ideabox',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'IDEA_STALE_DAYS',
    type: 'int',
    default: 7,
    min: 1,
    max: 365,
    description: 'Ennyi napnyi mozdulatlanság után kap "Elavult" jelzést egy "új" státuszú ötlet.',
    module: 'ideabox',
    secret: false,
    requiresRestart: false,
  },
  // --- Audit log module ---
  {
    key: 'AUDIT_LOG_RETENTION_DAYS',
    type: 'int',
    default: 90,
    min: 1,
    max: 3650,
    description: 'Az audit napló (config-változások, ötletláda-audit, store-fájl események) megőrzési ideje napokban. Régebbi bejegyzések a napi sweepkor törlődnek.',
    module: 'audit',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'AUDIT_LOG_MAX_ENTRIES',
    type: 'int',
    default: 10000,
    min: 100,
    max: 1000000,
    description: 'Az audit napló összes forrásra vetített maximális bejegyzésszáma. Az API lekérések ennél soha nem adnak vissza többet (forrásanként egyéni limit: AUDIT_LOG_MAX_ENTRIES / 3).',
    module: 'audit',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'VAULT_ACL_MODE',
    type: 'string',
    default: 'audit',
    valueSet: ['audit', 'enforce'],
    description: 'A vault-olvasás hozzáférés-szabálya. audit = minden olvasás naplózva, semmi nem tiltva; enforce = egy ügynök-nevet bevalló hívó (X-Agent-Id) csak a store/vault-acl.json-ban neki engedett titkot kapja meg, és a feloldó szkriptek nem oldanak fel helyben, ha a dashboard nem érhető el. Nyom és hozzáférés-szabály, nem elzárás: minden ügynök ugyanazzal a felhasználóval fut, és a mesterkulcs-fájl olvasható.',
    module: 'audit',
    secret: false,
    requiresRestart: false,
    loosens: (oldValue: string, newValue: string) => oldValue.trim() === 'enforce' && newValue.trim() !== 'enforce',
  },
  {
    // VAULTSZELES826 PR-A: the observation week for sub-agent OWN tokens (AGENT_TOKENS). enforce is the code default and
    // today's behaviour; audit is set by the owner for the week before the per-secret list exists (Samu 74555).
    key: 'VAULT_ACL_AGENT_MODE',
    type: 'string',
    default: 'enforce',
    valueSet: ['enforce', 'audit'],
    description: 'Az al-ügynök SAJÁT tokenjének (AGENT_TOKENS) vault-olvasási szabálya. enforce (alapértelmezés) = csak a store/vault-acl.json-ban neki engedett titkot kapja meg; audit = megfigyelési hét: minden olvasás átmegy és naplózódik azzal, hogy enforce mellett tiltva lenne-e, ebből javasolható a titkonkénti lista (scripts/vault-acl-suggest.mjs). Az SSH-anyag és a vault al-erőforrásai mindkét állásban tiltottak. Az audit lazítás: csak dashboard-belépéssel állítható. Nyom és hozzáférés-szabály, nem elzárás.',
    module: 'audit',
    secret: false,
    requiresRestart: false,
    loosens: (oldValue: string, newValue: string) => oldValue.trim() !== 'audit' && newValue.trim() === 'audit',
  },
  {
    // vault-program-login.ts: lets the server run a local program that gets a vault password, so it is off by default.
    key: 'VAULT_PROGRAM_LOGIN',
    type: 'string',
    default: 'off',
    valueSet: ['off', 'on'],
    description: 'Webes belépés a széfből helyi programmal a böngésző helyett. off (alapértelmezés) = a program-login hívás nem létezik, és a bejegyzéshez program sem adható meg; on = a tulajdonos a bejegyzéshez megadhat egy Python-szkriptet a teljes útjával és a sha256 összegével, amelyet a szerver a széf jelszavával elindít. Csak a saját tokennel (AGENT_TOKENS, AGENT_TOKENS_FOR) hívó, a bejegyzésnél engedélyezett al-ügynök indíthatja.',
    module: 'audit',
    secret: false,
    requiresRestart: false,
    overridesOnly: true,
    ownerGated: true,
  },
  {
    // COLLANLOCK1120 (Refs #2929, Samu 82467): the precondition of turning the colleague login on with an open bind.
    // auto (default) locks only while the colleague login is actually in use; existing installs that open WEB_HOST
    // for their own remote access (Docker, VPS) change nothing until a colleague account exists.
    key: 'COLLEAGUE_LAN_LOCK',
    type: 'string',
    default: 'auto',
    valueSet: ['auto', 'on', 'off'],
    description: 'Kolléga-zár nyitott hálózati címnél. Ha aktív, egy másik gépről (a LAN-ról, egy konténer-hálózatról) érkező kérés a sima HTTP-listeneren: a kolléga-felület (kolléga-belépés, a hatókörös tábla, a kolléga-oldal) változatlanul elérhető; a böngészős belépés (gazda-jelszó, TOTP, setup-kód, operátor-kulcs) tiltott; minden más kérésnél a zár minden böngésző-cookie-t eldob, így csak fejlécben vagy query-ben hozott gépi hitelesítés (ügynök- vagy dashboard-token, eszközkulcs, föderáció, Teams bot-token) érvényesül. A gazda böngészővel a LAN-ról nem tud belépni: a gépről, Tailscale Serve-en, SSH-tunnelen vagy a HTTPS nyilvános listeneren (WEB_PUBLIC_PORT) jön be. A gépi tokenek sima HTTP-n továbbra is titkosítatlanul utaznak (ez a TLS-kérdés, gazda-döntés). auto (alapértelmezés): akkor aktív, ha a WEB_HOST nem loopback, van legalább egy engedélyezett kolléga-fiók, és a hatókörös tábla be van kapcsolva; különben semmi nem változik. on: mindig aktív. off: soha. Az off megnyitja a LAN felé a gazda belépését és munkamenetét titkosítatlan HTTP-n, és a LAN-ról bárki kimerítheti a gazda belépési keretét; ezért az off és az on -> auto lazítás: csak dashboard-belépéssel állítható, a .env-ben álló lazító érték nem hat.',
    module: 'system',
    secret: false,
    requiresRestart: false,
    loosens: (oldValue: string, newValue: string) => {
      const rank = (v: string) => ({ on: 2, auto: 1, off: 0 } as Record<string, number>)[v.trim().toLowerCase()] ?? 1
      return rank(newValue) < rank(oldValue)
    },
  },
  {
    // SKILLAPPROVALOFF1101 (owner, Slack 2026-11-01 22:35): switchable, OFF by default. The scan, the hash binding and
    // an audit line run in both positions; only the hold for the owner's approval is what the switch turns on.
    // SKILLQUARANTINEDEF1109 (owner, Slack 2026-11-18, "Vevőknél is KI"; overrides Rec0CGYNBMRL0 = A of 2026-11-16):
    // the default is OFF again, on customer installs too, so the skill factory is not slowed down. The scan, the hash
    // binding, the audit line and the hold of a strong-shape finding run with the switch off as well.
    key: 'SKILL_QUARANTINE',
    type: 'boolean',
    default: '0',
    description: 'Skill-karantén. Bekapcsolva minden új vagy javított skill (javaslat, generálás, import) a gazda jóváhagyásáig karanténban vár. Kikapcsolva (alapértelmezés) azonnal élesedik; a scan, a hash-kötés és az auditsor ilyenkor is lefut, és ha a scan nem tudja a skillt teljesen megmutatni (például mert a találati lista elérte a felső korlátját), vagy erős mintát talál benne (hamisított címke vagy fejléc, utasítás-felülírás, láthatatlan Unicode, letöltött kód futtatása, hosszú kódolt blob), az nem élesedik, hanem jóváhagyásra vár. Kikapcsolni (lazítás) csak a dashboard-belépéssel lehet.',
    module: 'audit',
    secret: false,
    requiresRestart: false,
    loosens: (oldValue: string, newValue: string) => ['1', 'true', 'yes', 'on'].includes(oldValue.trim().toLowerCase()) && !['1', 'true', 'yes', 'on'].includes(newValue.trim().toLowerCase()),
  },
  {
    key: 'AGENT_TOKENS',
    type: 'boolean',
    default: '0',
    description: 'Saját dashboard-token minden al-ügynöknek (agents/<név>/.dashboard-token, 0600). Bekapcsolva az al-ügynök a következő indításkor saját tokent kap, a CLAUDE.md-je erre a fájlra mutat, és a szerver ezzel a tokennel csak az ügynök-API-t engedi (üzenetek, kanban, memória, napi napló, jóváhagyás-kérés, ütemezés- és vault-olvasás a store/vault-acl.json szerint): ütemezést nem írhat, és minden from/agent_id/author mező csak a saját neve lehet. Kikapcsolva (alapértelmezés) minden ügynök a közös store/.dashboard-token-t használja, mint eddig; visszakapcsoláskor az indítás a CLAUDE.md-t visszaírja a közös tokenre. Baleset elleni védelem, nem elzárás: minden ügynök ugyanazzal a felhasználóval fut, és a közös token fájlja olvasható.',
    module: 'audit',
    secret: false,
    requiresRestart: false,
    loosens: (oldValue: string, newValue: string) => ['1', 'true', 'yes', 'on'].includes(oldValue.trim().toLowerCase()) && !['1', 'true', 'yes', 'on'].includes(newValue.trim().toLowerCase()),
  },
  {
    // AGENTTOKENS1104: ANY change needs the owner: adding a name narrows that agent, so an agent could cut off another.
    key: 'AGENT_TOKENS_FOR',
    type: 'string',
    default: '',
    description: 'Saját dashboard-token csak a felsorolt al-ügynököknek (név, vesszővel vagy szóközzel elválasztva). Ugyanazt a szűkített jogkört adja, mint az AGENT_TOKENS, de szigorúbb: a listás ügynök érvényes saját token nélkül NEM indul el, a közös tokenre nem esik vissza. Egy éppen futó ügynök a felvétel után is a közös tokennel megy tovább, a saját tokent a következő indulásakor kapja meg. Levétel után a következő indulása törli a token fájlját, és visszaáll a közös tokenre. A jegyzetek (/api/notes) és a PDF-készítés (/api/pdf/render) a saját tokennel nem érhetők el, titkot pedig csak a store/vault-acl.json szerint olvashat. A fő ügynökre, a heartbeatre és távoli gépen futó ügynökre nem állítható. Üresen (alapértelmezés) senkire nem vonatkozik. Itt módosítani csak dashboard-belépéssel lehet; egy-egy ügynök felvételét vagy levételét a gazda a Gromzo-appban is jóváhagyhatja. A .env-ben álló érték nem érvényesül.',
    module: 'audit',
    secret: false,
    requiresRestart: false,
    overridesOnly: true,
    ownerGated: true,
  },
  // STOREWATCHEXCL1111 review B1: adding a name loosens the audit, so this key is overrides-only (a loosening .env line is ignored).
  {
    key: 'STORE_WATCH_EXCLUDE',
    type: 'string',
    default: '',
    description: 'A store/ alatti felső szintű könyvtárak, amelyeket a store-figyelő (az ügynökök által a store/-ban létrehozott fájlok naplója) induláskor nem jár be és nem figyel. Nagy, gyorsan változó futásidejű fákra való: Linuxon a figyelő minden fájlra és könyvtárra külön inotify-figyelést tesz. Csak könyvtárnevek, perjel nélkül, vesszővel elválasztva (pl. build-cache,old-runs). Üresen (alapértelmezés) minden figyelve marad. Egy név felvétele lazítás, mert a kizárt fában létrehozott fájl nem kerül a naplóba: csak dashboard-belépéssel állítható, és a .env-ben álló érték nem érvényesül. A dashboard újraindítása után lép életbe.',
    module: 'audit',
    secret: false,
    requiresRestart: true,
    validate: (v) => v.split(',').map(s => s.trim()).filter(Boolean).some(s => s === '.' || s === '..' || /[/\\\0]/.test(s))
      ? 'Csak felső szintű könyvtárnevek, vesszővel elválasztva; perjel, "." és ".." nem lehet.'
      : null,
    loosens: (oldValue, newValue) => {
      const prev = parseStoreWatchExclude(oldValue)
      return [...parseStoreWatchExclude(newValue)].some((n) => !prev.has(n))
    },
  },
  // --- Token usage module ---
  {
    key: 'TOKEN_USAGE_RETENTION_DAYS',
    type: 'int',
    default: 90,
    min: 7,
    max: 3650,
    description: 'A token-használati napló (token_usage tábla) megőrzési ideje napokban. A napi sweep ennél régebbi sorokat törli, így a tábla nem nő korlátlanul. A modell-javaslat csak az utolsó 30 napot nézi, de a token-dashboard (from nélkül a teljes táblát olvassa) és a havi költség-ledger (bármely korábbi hónap) annyira nyúl vissza, amennyit a megőrzés enged: a csökkentése ezek előzményét is rövidíti.',
    module: 'system',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'CONVERSATION_LOG_RETENTION_DAYS',
    type: 'int',
    default: 0,
    min: 0,
    max: 3650,
    description: 'A csatorna-beszélgetés napló (conversation_log tábla) megőrzési ideje napokban. 0 = örökre megőrzi (ez az alapértelmezés, a napi sweep ilyenkor semmit nem töröl). Ha bekapcsolod, a javasolt érték 90 nap: a napi digest és a heartbeat csak az utolsó napokat nézi. Figyelem: ha a naplót audit-forrásnak használod, a bekapcsolás az ennél régebbi sorokat véglegesen törli.',
    module: 'system',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'OTEL_SPAN_RETENTION_DAYS',
    type: 'int',
    default: 0,
    min: 0,
    max: 365,
    description: 'A trace-telemetria (otel_spans tábla) megőrzési ideje napokban. 0 = örökre megőrzi (ez az alapértelmezés, a napi sweep ilyenkor semmit nem töröl). Ha bekapcsolod, a javasolt érték 14 nap: tisztán diagnosztikai adat, ezért rövidebb a többinél.',
    module: 'system',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'AGENT_MESSAGE_RETENTION_DAYS',
    type: 'int',
    default: 0,
    min: 0,
    max: 3650,
    description: 'A lezárt (done/failed) ágensközi üzenetek (agent_messages tábla) megőrzési ideje napokban. 0 = örökre megőrzi (ez az alapértelmezés, a napi sweep ilyenkor semmit nem töröl). Ha bekapcsolod, a javasolt érték 30 nap. A pending és delivered sorok SOHA nem törlődnek koruk miatt, mert azok még kézbesítés/feldolgozás alatt állnak.',
    module: 'system',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'TOOL_CALL_LOG_RETENTION_DAYS',
    type: 'int',
    default: 0,
    min: 0,
    max: 365,
    description: 'A tool-hívás napló (tool_call_log tábla) megőrzési ideje napokban. 0 = örökre megőrzi (ez az alapértelmezés, a napi sweep ilyenkor semmit nem töröl). Ha bekapcsolod, a javasolt érték 30 nap: a workflow-jelölt elemzés az utolsó napokból dolgozik.',
    module: 'system',
    secret: false,
    requiresRestart: false,
  },
  // --- Channels module ---
  {
    key: 'MAIN_AGENT_ISOLATED_CONFIG',
    type: 'boolean',
    default: '0',
    description: 'Bármely platformon: a fő channels-agent kapjon-e saját, izolált CLAUDE_CONFIG_DIR-t (mint a sub-agentek). Bekapcsolva a fő agent a hosszú élettartamú fleet setup-tokenből (store/.claude-oauth-token) hitelesít, nem a megosztott, önmagát frissítő session-hitelesítésből (macOS: rotálódó Keychain OAuth-session; Linux: megosztott ~/.claude/.credentials.json) -- mindkettő periodikusan lejár. Ha a token exportálva van, a dokumentált precedencia szerint az nyer a /login session-nel szemben. A korábbi "a lejárt fájl nyer" állítás (2026-07-23) FELÜLMÉRVE 10-09 (flotta-mérés, msg 36667, issue #1805): Claude Code 2.1.294-en lejárt credentials-fájl mellett az érvényes env-token hitelesített; a Keychainben tárolt login esetét ez nem mérte. Token hiányában no-op. A módosítás a channels session újraindításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'BASH_EGRESS_HOST_ALLOW',
    type: 'boolean',
    default: '0',
    description: 'Bash-letöltés hoszt szerint (curl https:// és wget). Kikapcsolva (alapértelmezés) a "Bash(curl *https://*)" és "Bash(wget *)" deny-szabályok minden ágensen tiltják ezt a két parancsot, hoszttól függetlenül; a store/egress-vendor-hosts.json listája rájuk nem hat, mert a deny minden engedélyt felülír. Bekapcsolva ez a négy deny-sor lekerül azokról az ágensekről, amelyeken a bash-egress-parser hook fut (a fő ágensen ehhez a dashboard a projekt .claude/settings.local.json fájljába --main-scope bejegyzést tesz, kikapcsoláskor kiveszi; a követett .claude/settings.json egyik állásban sem változik), és a hook dönt: localhost, helyi hálózat és a vendor-listán szereplő hoszt átmegy, minden más tiltva marad. A rövidített kapcsolót a hook úgy oldja fel, ahogy a curl és a wget; tiltva marad az ismeretlen vagy kétértelmű kapcsoló, a wget -e (néhány ártalmatlan beállítás kivételével), a konfigfájlból olvasott cél (curl -K, wget -i/--config), a proxy- vagy rc-változó (https_proxy, WGETRC, CURL_HOME, HOME) megadása a parancsban, és a futásidőben kiszámított cél (változóból, fájlból vagy $(...)-ből jövő hoszt, pl. a vaultból kiolvasott URL): a hosztnak szó szerint a parancsban kell állnia. MARADÉK KOCKÁZAT: egy korábbi hívással megírt ~/.wgetrc vagy ~/.curlrc proxyt vagy további URL-t adhat minden curl/wget futásnak, ezt a hook nem látja; és az átirányítás (a wget alapból, a curl -L-lel követi) a vendor-hosztról más hosztra is vihet. A gazda saját Claude-sessionje egyik állásban sem korlátozott. Az nc/ncat/telnet tiltás mindkét állásban marad. A módosítás a dashboard újraindításakor és az ágensek következő indításakor lép életbe.',
    module: 'system',
    secret: false,
    requiresRestart: true,
    // Switching it ON removes the curl/wget denies: a loosening (ENVRELAXGATE1104 step 2, EGM M4).
    loosens: (oldValue: string, newValue: string) => !['1', 'true', 'yes', 'on'].includes(oldValue.trim().toLowerCase()) && ['1', 'true', 'yes', 'on'].includes(newValue.trim().toLowerCase()),
  },
  {
    key: 'BASH_SANDBOX_AGENTS',
    type: 'string',
    default: '',
    // Taking an agent OFF the list loosens it; adding one does not.
    loosens: (oldValue, newValue) => {
      const ids = (v: string) => new Set(v.split(/[\s,]+/).map((w) => w.trim().toLowerCase()).filter(Boolean))
      const next = ids(newValue)
      return [...ids(oldValue)].some((id) => !next.has(id))
    },
    description: 'Bash-sandbox ágensenként (Claude Code beépített sandboxa, macOS). Az itt felsorolt ágensek (azonosító, vesszővel vagy szóközzel elválasztva, pl. "soma") minden Bash-parancsa és annak minden gyerekfolyamata, a fájlba írt és úgy futtatott szkript is (python3 crawl.py), csak a store/egress-vendor-hosts.json listáján szereplő hosztot éri el (a "domains" bejegyzés aldomainjeivel együtt), a localhostot és a helyi hálózatot. Minden más hoszt kérdés nélkül tiltva, nyers sockettel is. Írni a saját mappájába, a ~/worktrees/<azonosító> alá, a temp-mappába és a store/bash-sandbox-write-paths.json-ban neki megadott helyekre tud. A beállítást a dashboard minden indításkor a store/bash-sandbox/<azonosító>.settings.json fájlba írja, és --settings kapcsolóval adja át; ha nem tudja megírni, vagy az ágens távoli gépen fut, az ágens NEM indul el. Üresen (alapértelmezés) senki nincs sandboxban. A fő ágensre nem hat. Ágenst felvenni bármely hívó tud, LEVENNI csak bejelentkezett gazda-session vagy teljes jogú eszközkulcs (a közös tokennel nem, mert azt minden ágens is birtokolja), illetve a store/config-overrides.json kézi szerkesztése. NEM fedi: a hookok és az MCP-szerverek hálózatát (azok a sandboxon kívül futnak), a Write/Edit eszközt, és a headless Chrome-ot (a sandboxban nem indul el). A módosítás az ágens következő indításakor lép életbe.',
    module: 'system',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'INBOX_NUDGE_BATCH_MINUTES',
    type: 'int',
    default: 0,
    min: 0,
    max: 120,
    description: 'A fő ágenst a neki jött, NEM sürgős ügynök-üzenetek csak akkor ébresztik, ha a legrégebbi már ennyi perce vár: addig gyűlnek, és egy ébresztéssel legfeljebb 10 üzenetet kap meg (a többi a következő ébresztésnél jön; kevesebb kör, kevesebb token). A sürgős, a rendszer- és a gazda-üzenet, valamint a magas prioritású sor azonnal ébreszt. A gazda bármely üzenete közben is mindent felvesz. 0 = kikapcsolva (a korábbi viselkedés: kb. 10 másodperc után ébreszt).',
    module: 'system',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'AGENT_DISALLOWED_TOOLS',
    type: 'string',
    default: '',
    validate: (v) =>
      v.split(/[\s,]+/).filter(Boolean).every((t) => (DISABLEABLE_TOOLS as readonly string[]).includes(t))
        ? null
        : `Csak ezek közül, vesszővel elválasztva: ${DISABLEABLE_TOOLS.join(', ')}.`,
    description: 'Beépített Claude Code eszközök, amelyeket egyik ügynök (a fő ágens is) NEM kap meg: a leírásuk így nem utazik minden hívásban (kevesebb token). Csak a nem használt eszközök közül választható: Artifact, Workflow, SendFeedback, ReportFindings, ScheduleWakeup. Vesszővel elválasztva; üres = mind megmarad. Az ügynök következő indításakor lép életbe.',
    module: 'system',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'ROOT_CLAUDEMD_EXCLUDE_AGENTS',
    type: 'string',
    default: '',
    // Adding an agent (or '*') drops the install root's CLAUDE.md, fleet rules included, for it: a loosening, so only
    // the owner can save it. Taking one off restores the rules and stays open to everyone.
    loosens: (oldValue, newValue) => {
      const ids = (v: string) => new Set(v.split(/[\s,]+/).map((w) => w.trim()).filter(Boolean))
      const old = ids(oldValue)
      return [...ids(newValue)].some((id) => !old.has(id))
    },
    // agentExcludesRootClaudeMd reads the .env line too (the released path), so it must not be reported as ignored.
    envStillApplies: true,
    validate: (v) =>
      v.split(/[\s,]+/).filter(Boolean).every((n) => n === '*' || AGENT_NAME_RE.test(n))
        ? null
        : 'Ügynöknevek vesszővel elválasztva (pl. pm,reviewer), vagy * minden al-ügynökre.',
    description: 'Al-ügynökök, akik NEM töltik be a telepítés gyökerében álló CLAUDE.md-t (a fő ágens személyiségét és a közös szabályokat), csak a sajátjukat: így egy hívás a gyökér CLAUDE.md méretével kisebb. Vesszővel elválasztott ügynöknevek, vagy * minden al-ügynökre, a később létrehozottakra is. A fő ágensre nem hat. FIGYELEM: a kizárt ügynök a gyökér közös szabályait sem kapja meg, ezért előbb a saját CLAUDE.md-jébe kell kerülniük. Ügynököt felvenni csak bejelentkezett gazda-session tud (a közös tokennel és eszközkulccsal nem), levenni bárki. A .env ROOT_CLAUDEMD_EXCLUDE_AGENTS sora (a korábbi út) ettől függetlenül érvényes marad, a kettő összeadódik. A módosítás az ügynök következő indításakor lép életbe.',
    module: 'system',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'SKILL_LISTING_BUDGET_FRACTION',
    type: 'string',
    default: '',
    validate: (v) =>
      v.trim() === '' || skillListingBudgetFraction(v) !== null
        ? null
        : 'Tört 0 és 1 között, ponttal írva (pl. 0.005), vagy üresen a Claude Code saját értéke (0.01) él.',
    description: 'Mekkora részét kaphatja a kontextusablaknak (karakterben) a skill-lista, amit a Claude Code minden al-ügynök munkamenetének elküld. Üresen a Claude Code saját értéke él (0.01, vagyis 1%). Kisebb érték kevesebb tokent jelent hívásonként: ha a lista nem fér bele, a legritkábban használt skillek LEÍRÁSA marad ki (a nevük megmarad és hívhatók), a többié teljes marad. Az al-ügynökök settings.json-jába kerül (skillListingBudgetFraction), a fő ágensébe nem; az érték törlésekor a következő indításnál kikerül onnan. A módosítás az ügynök következő indításakor lép életbe.',
    module: 'system',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'AGENT_EFFORT_LEVEL',
    type: 'string',
    default: '',
    validate: (v) =>
      agentEffortLevelMap(v) !== null
        ? null
        : `Egy szint (${EFFORT_LEVELS.join(', ')}) minden ügynökre, vagy vesszővel elválasztott név=szint párok, ahol a név * is lehet (pl. *=medium,uzemelteto=high).`,
    description: `Az ügynökök munkamenetének gondolkodási szintje (effort), kézi settings.json-szerkesztés nélkül. Üresen (alapértelmezés) a dashboard nem nyúl az efforthoz, a fájlok változatlanok. Egy szint (${EFFORT_LEVELS.join(', ')}) minden ügynökre érvényes; név=szint párokkal ügynökönként állítható, a * minden ügynököt jelent, és a név szerinti pár erősebb a *-nál (pl. *=medium,uzemelteto=high). Az al-ügynök projekt-settings.json-jába effortLevel kerül, a saját config-gyökerének settings.json-jába pedig env.CLAUDE_CODE_EFFORT_LEVEL (ez nyer minden más effort-beállítás felett). A fő ágensnél csak akkor ír, ha saját config-gyökéren fut (MAIN_AGENT_ISOLATED_CONFIG vagy MAIN_AGENT_CONFIG_DIR); ha a közös ~/.claude-ot használja, nem nyúl hozzá. A háttér-munkásokra (heartbeat, memória-kivonat, ügynök-létrehozás, feladatbontás) sem az egy szint, sem a * nem hat, csak a kifejezett worker=szint pár (pl. *=high,worker=low). A beállítás törlése NEM veszi ki a korábban beírt értéket: visszaállni a régi szint kifejezett megadásával lehet. A módosítás az ügynök következő indításakor lép életbe.`,
    module: 'system',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'NOTIFY_SLACK_TARGET',
    type: 'string',
    default: '',
    description: 'A tulajdonosnak szóló értesítések (heartbeat-összefoglaló, biztonsági és egyéb gazda-értesítések) Slack-célja: "dm" (a gazda DM-je), egy csatorna neve a store/slack-channels.json térképből, vagy egy C/G/D-vel kezdődő Slack-azonosító. Üresen (alapértelmezés) nincs Slack-küldés. A küldés a fő ágens Slack-bot tokenjével megy. Egy D-vel kezdődő azonosítóra a jóváhagyás-kérések is közvetlenül ide mennek; minden változásáról a RÉGI cél értesítést kap.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    // APPROVALSLACK1030 (Samu 66026): the owner's approval requests go here, so ANY change needs the owner's session.
    loosens: (oldValue: string, newValue: string) => oldValue.trim() !== newValue.trim(),
  },
  {
    key: 'NOTIFY_SLACK_ALERT_TARGET',
    type: 'string',
    default: '',
    description: 'Az üzemeltetési riasztások (watchdog, újraindítás, beragadt munkamenet, context-guard) Slack-célja, ugyanabban az alakban, mint a NOTIFY_SLACK_TARGET. Üresen a NOTIFY_SLACK_TARGET-et használja.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    // Where every alert goes FIRST (slack-notify.mjs): any change re-routes them, like NOTIFY_SLACK_TARGET (Dani's #2500
    // review). So it is overrides-only, and a .env line never counts.
    loosens: (oldValue: string, newValue: string) => oldValue.trim() !== newValue.trim(),
  },
  {
    key: 'NOTIFY_TELEGRAM',
    type: 'boolean',
    default: '1',
    description: 'Menjen-e az értesítés Telegramra is. Bekapcsolva (alapértelmezés) a Telegram-küldés változatlan, a Slack mellé kerül. Kikapcsolva, ha van Slack-cél, csak Slackre megy; ha a Slack-küldés elbukik, a Telegram tartalékként mégis kimegy, hogy semmi ne vesszen el.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'NOTIFY_TELEGRAM_FALLBACK',
    type: 'boolean',
    default: '1',
    description: 'Mehet-e Telegram TARTALÉKKÉNT, ha a Slack-értesítés nem megy ki (nincs Slack-cél, a Slack-modul nem töltődik be, vagy a küldés hibát ad). Bekapcsolva (alapértelmezés) semmi nem vész el: a Telegram átveszi. Kikapcsolva a Telegram SOHA nem kap értesítést tartalékként: a Slack-hiba hangos naplósor (a notify.sh nem nullával lép ki), és az ütemezett feladatok tartalék-utasítása is a notify.sh-t nevezi meg. A NOTIFY_TELEGRAM a "menjen-e MELLÉ" kérdés, ez a "menjen-e HELYETTE".',
    module: 'channels',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'NOTIFY_GROMZO',
    type: 'string',
    default: 'off',
    description: 'A tulajdonosnak szóló értesítések (heartbeat-összefoglaló, biztonsági és egyéb gazda-értesítések, üzemeltetési riasztások, notify.sh) Gromzo-útja, a fő ügynök Gromzo-csatornáján át, akkor is, ha a Gromzo nem az elsődleges csatorna. "off" (alapértelmezés): nincs Gromzo-út, minden a mai módon megy. "fallback": a Slack és a Telegram az első, és ha egyik sem viszi ki (vagy a Telegram-tartalék ki van kapcsolva), az értesítés a Gromzón megy ki, elöl jelölve, hogy a Slack nem ment ki. "on": a Gromzo az első. Ha a Gromzo-csatorna éppen nem él, az értesítés sorban vár, és akkor megy ki, amikor újra él; a Slack és a Telegram csak akkor jön, ha a fő ügynöknek nincs Gromzo-csatornája, vagy a várakozó sor betelt. A jelszó-visszaállító kód soha nem megy ezen az úton. Itt módosítani csak dashboard-belépéssel lehet; a három érték közti váltást a gazda a Gromzo-appban is jóváhagyhatja.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    validate: (v) => (['', 'off', 'fallback', 'on'].includes(v.trim()) ? null : 'off, fallback vagy on'),
    // Re-routes owner notifications into the main agent's inbox: any change needs the owner's session, like the
    // Slack targets above.
    loosens: (oldValue: string, newValue: string) => oldValue.trim() !== newValue.trim(),
  },
  // Boot-time const in src/config.ts, like the opt-in switches further down this
  // module -- so a saved value takes effect only after the dashboard restarts.
  // It sits HERE, next to the notify switches, because its default is ON: the
  // comment above that lower block says its entries default to '0', which would
  // not be true of this one.
  {
    key: 'NOTIFY_ROUTINE_ALERTS',
    type: 'boolean',
    default: '1',
    description: 'Menjenek-e ki a csatornára a routine (önjavító recovery) értesítések: a flotta saját újraindításai és beragadásai, például "a fő session beragadt, automatikusan újraindítottam", "a session eltűnt, újraindítom". Alapértelmezés: BE, a viselkedés változatlan. Kikapcsolva (off/0) a sendRoutineAlert csak naplót ír (dashboard.log), a csatornára nem küld semmit; a VALÓDI hiba-értesítések (sendAlert, például "az automatikus újraindítás NEM sikerült") másik függvényen mennek ki, és ettől függetlenül mindig kimennek. A módosítás a dashboard újraindításakor lép életbe (boot-time const, nem a settings-store live-olvasásos útja).',
    module: 'channels',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'SLACK_OWNER_USER_ID',
    type: 'string',
    default: '',
    description: 'A gazda Slack user-azonosítója (U...), a "dm" cél ehhez nyit DM-et. Üresen a fő ágens Slack access.json-jából veszi, ha ott pontosan egy engedélyezett felhasználó áll. Ha a Slack-reakciós jóváhagyás be van kapcsolva, ennek a felhasználónak a ✅/❌ reakciója dönt; minden változásáról a RÉGI azonosító DM-et kap.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    // APPROVALSLACK1030 (2), Samu 65935: this id names whose Slack reaction approves, so ANY change of it needs the
    // owner's session; with the shared token an agent could make itself the approver.
    loosens: (oldValue: string, newValue: string) => oldValue.trim() !== newValue.trim(),
  },
  {
    // OWNERAUTHGUESS1106 (Samu 71849): the owner of the Telegram chat commands. With several paired DMs and the
    // installer's ALLOWED_CHAT_ID=0 nobody is guessed any more: the commands stop until this is set. Not the memory key
    // (ALLOWED_CHAT_ID), not OWNER_ALERT_CHAT_ID (a delivery target).
    key: 'TELEGRAM_OWNER_USER_ID',
    type: 'string',
    default: '',
    description: 'A gazda Telegram-felhasználói azonosítója (pozitív szám, a saját chated száma): ő futtathatja a chat-parancsokat (/status, /model ...), és az ő üzenete számít a gazda utasításának, amikor egy friss munkamenet visszatölti az előzményt (másé idézetként, adatként jön vissza). Üresen a régi szabály marad: egy pozitív ALLOWED_CHAT_ID, vagy ha az nincs, a fő bot egyetlen párosított DM-je. Ha több DM van párosítva (pl. gazda és családtag) és az ALLOWED_CHAT_ID nincs kitöltve, a rendszer nem találgat: a chat-parancsok addig nem futnak, amíg ezt be nem állítod. Azt dönti el, KI a gazda: hova menjenek a riasztások, azt az OWNER_ALERT_CHAT_ID mondja meg, az emlékek kulcsa pedig változatlanul az ALLOWED_CHAT_ID marad, ezt a beállítás nem mozdítja.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    // a positive Telegram user id or empty; refused otherwise, never stored and ignored later
    validate: (v: string) => (v.trim() === '' || /^[1-9][0-9]{0,19}$/.test(v.trim())
      ? null
      : 'Pozitív Telegram-felhasználói azonosító kell (a saját chated száma, pl. 1268077055); csoport (negatív szám) nem lehet. / A positive Telegram user id is required (your own chat number, e.g. 1268077055); a group (a negative number) is not allowed.'),
    // whose chat commands run: ANY change needs the owner's session, as SLACK_OWNER_USER_ID
    loosens: (oldValue: string, newValue: string) => oldValue.trim() !== newValue.trim(),
  },
  {
    key: 'APPROVAL_SLACK_REACTIONS',
    type: 'string',
    default: 'off',
    description: 'Slack-reakciós jóváhagyás (APPROVALSLACK1030): bekapcsolva (on) a jóváhagyás-kérés a gazda Slack-DM-jébe EGY üzenetként megy, és a gazda ✅ (jóváhagy) vagy ❌ (elutasít) reakcióját a szerver maga ellenőrzi. Csak kifejezett SLACK_OWNER_USER_ID mellett, és csak olyan kérésre, amelynek tartalmát a szerver ellenőrizni tudja (levélnél a teljes boríték, a horgonnyal egyezően); minden más kérésnél a döntés a dashboardon marad. Alapból KI.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    validate: (v: string) => (['on', 'off'].includes(v.trim().toLowerCase()) ? null : 'on vagy off'),
    // Switching it ON opens one more way to approve: that needs the owner's session.
    loosens: (oldValue: string, newValue: string) => oldValue.trim().toLowerCase() !== 'on' && newValue.trim().toLowerCase() === 'on',
  },
  {
    key: 'APPROVAL_SLACK_REPLIES',
    type: 'string',
    default: 'off',
    description: 'Slack-válaszos jóváhagyás (APPROVALSLACK1030 B): bekapcsolva (on) a jóváhagyás-kérés a gazda Slack-DM-jébe EGY üzenetként megy, és a gazda beírt "mehet" (jóváhagy) vagy "nem" (elutasít) válaszát a szerver maga olvassa el: a kérés szálában, vagy közvetlenül a kérés után, ha közben senki más nem írt. Csak kifejezett SLACK_OWNER_USER_ID mellett. Leírás-alapú kérésnél a gazda a kérő ügynök leírását hagyja jóvá (vállalt kockázat). Az állandó kategóriák, a data_delete és a boríték nélküli levél a dashboardon marad. Alapból KI; a bekapcsolás a gazda döntése.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    validate: (v: string) => (['on', 'off'].includes(v.trim().toLowerCase()) ? null : 'on vagy off'),
    // Switching it ON opens one more way to approve: that needs the owner's session (Samu 67693: the owner's own step).
    loosens: (oldValue: string, newValue: string) => oldValue.trim().toLowerCase() !== 'on' && newValue.trim().toLowerCase() === 'on',
  },
  {
    // MODELUPGRADEHINT1216: one owner message after a dashboard start when a sub-agent pins an older Claude model
    // than the dashboard offers in its family (src/web/model-upgrade-notify.ts). Read once, at the start.
    key: 'MODEL_UPGRADE_NOTIFY',
    type: 'boolean',
    default: '1',
    description: 'Modellfrissítés-jelzés: bekapcsolva a dashboard indulása után két perccel egyetlen üzenet megy a gazdának, ha egy al-ügynök rögzített Claude-modellen fut, és ugyanabból a családból újabb is választható (például Sonnet 4.6 helyett Sonnet 5.5). Minden ügynök és új modell párosról csak egyszer szól (store/model-upgrade-notified.json); ha a küldés nem sikerül, a következő indításkor újra próbálja. Olyan modellről, amit a telepített Claude CLI még nem tud elindítani, csak a CLI frissítése után szól. Rögzített modellt nem vált át magától: váltani az ügynök beállításaiban lehet. A „Mindig a legújabb” értékre állított ügynök induláskor vált, és ha más modellt kapott, arról is ez a kapcsoló szerint megy üzenet. A kártyán látható jelzést ez a kapcsoló nem érinti. A fő ügynök, az öröklött modell, a Codex-motor és az egyéni szolgáltató kimarad. Alapértelmezés: bekapcsolva. A módosítás a dashboard következő indításakor lép életbe.',
    module: 'agents',
    secret: false,
    requiresRestart: true,
  },
  {
    // AGENTCREATEPR2-1119: a new way to create an agent (a request the owner approves in a channel), so off by default
    // and switching it on needs the owner's session.
    key: 'AGENT_CREATE_VIA_APPROVAL',
    type: 'string',
    default: 'off',
    description: 'Ügynök-létrehozás jóváhagyással (AGENTCREATEPR2-1119): bekapcsolva (on) egy ügynök a közös tokennel is LEADHAT egy ügynök-specifikációt (POST /api/agent-specs); létrehozni nem tud. A szerver ellenőrzi és eltárolja a specifikációt, és jóváhagyást kér a gazdától; a gazdának mutatott szöveget a szerver állítja össze a tárolt specifikációból. Csak a gazda jóváhagyása után, a szerver hozza létre az ügynököt, ugyanazon az úton, mint a dashboardos létrehozás. Titok (bot-token) csak vault-hivatkozásként szerepelhet. Alapból KI.',
    module: 'agents',
    secret: false,
    requiresRestart: false,
    validate: (v: string) => (['on', 'off'].includes(v.trim().toLowerCase()) ? null : 'on vagy off'),
    loosens: (oldValue: string, newValue: string) => oldValue.trim().toLowerCase() !== 'on' && newValue.trim().toLowerCase() === 'on',
  },
  {
    // INTERNALAPPROVALS1222: the owner's one switch for changes that stay inside the server and his own accounts. Read by
    // src/web/internal-approvals.ts through the settings store and by scripts/hooks/calendar-invite-gate.py straight from
    // store/config-overrides.json; overrides-only through `loosens`, so a .env line cannot switch it to log.
    key: 'INTERNAL_APPROVALS',
    type: 'string',
    default: 'ask',
    description: 'A szerveren és a saját fiókon belül maradó lépések jóváhagyása (INTERNALAPPROVALS1222). ask (alapértelmezés): minden ilyen lépés a gazda gombjára vár, mint eddig. log: gomb nélkül lefut, és egy sor kerül a tett-naplóba (ki, mit, mikor). Ide tartozik: egy meglévő ütemezett feladat módosítása; fájl feltöltése, áthelyezése vagy másolása, PDF átalakítása és parancsikon létrehozása egy engedett Drive-mappába vagy a gazda munkamappájába (OWNER_DRIVE_FOLDER; ha az engedett mappa másokkal meg van osztva, a bele kerülő fájlt ők is látják); egy Drive-elem lomtárba tétele; egy ügynök saját emlékének törlése (a közös tokennel; a szövege a tett-naplóban megmarad). log mellett is gombot kér: megosztás, nyilvános link, más Drive-mappa, Google-fiók váltása, Slack-app jogkörének bővítése, valamint az ütemezésnél a shell-parancs és a preCheck (a levél-, poszt- és fizetés-kapun kívül futnak) és a kimenet címzettje (telegramChatId, channelProvider), más mezőkkel együtt is. Az ütemezés célpaneljét és gazdáját a fő ügynök gomb nélkül írja át (a szerver a hívó folyamatából látja, hogy a fő session kéri; Linuxon); al-ügynöktől a szerver mindezt visszautasítja, a fő ügynök nézi át és adja be. A fő ügynök saját sessionjéből más belső lépés is lefut gomb nélkül: ügynök vagy csatorna törlése, skill élesítése, egyedi parancs, ügynök-beállítások, Drive-hozzáférés elvétele (teljes lista: docs/heartbeat-autonomy.md); amit így töröl, a backups/deleted-without-button/ alá kerül. Levélre, posztra, üzenetre és fizetésre nincs hatása. log-ra csak bejelentkezett gazda-session állíthatja.',
    module: 'security',
    secret: false,
    requiresRestart: false,
    validate: (v: string) => (['ask', 'log'].includes(v.trim().toLowerCase()) ? null : 'ask vagy log'),
    loosens: (oldValue: string, newValue: string) => oldValue.trim().toLowerCase() !== 'log' && newValue.trim().toLowerCase() === 'log',
  },
  {
    // DRIVEALTALANOS1229: the owner's standing yes to work in his own Drive folders. Read by
    // scripts/hooks/calendar-invite-gate.py straight from store/config-overrides.json; overrides-only through `loosens`,
    // so a .env line cannot switch it on.
    key: 'DRIVE_WORK_WITHOUT_ASKING',
    type: 'string',
    default: 'off',
    description: 'Dolgozhatnak-e az ügynökök a gazda Google Drive-ján fájlonkénti jóváhagyás nélkül. off (alapértelmezés): egy helyi fájl feltöltése és egy meglévő fájl áthelyezése, másolása vagy átalakítása minden alkalommal a gazda gombjára vár. on: ezek gomb nélkül lefutnak, és egy sor kerül a tett-naplóba, ha a cél a gazda munkamappája (OWNER_DRIVE_FOLDER) vagy egy engedett mappa; ha a mappa másokkal meg van osztva, a bele kerülő fájlt ők is látják. on mellett is gombot kér: megosztás, nyilvános link, említés, fiókváltás, meglévő fájl felülírása feltöltéssel, lomtárba tétel és minden más mappa, az almappák is. A jelszavak és kulcsok ismert helyeiről feltölteni mindkét értéknél tilos. Itt on-ra csak bejelentkezett gazda-session állíthatja; a két érték közti váltást a gazda a Gromzo-appban is jóváhagyhatja.',
    module: 'security',
    secret: false,
    requiresRestart: false,
    validate: (v: string) => (['off', 'on'].includes(v.trim().toLowerCase()) ? null : 'off vagy on'),
    loosens: (oldValue: string, newValue: string) => oldValue.trim().toLowerCase() !== 'on' && newValue.trim().toLowerCase() === 'on',
  },
  {
    // MAINEXTRAHOOKS1123 (fleet review of #3064, (a)-(c)): the main agent may write the install-local extra hooks only
    // on the owner's opt-in. Read by scripts/hooks/db-write-gate.mjs straight from store/config-overrides.json (only
    // "on" there opens it, everything else is off) and by the extras loader in agent-scaffold.ts through the settings
    // store; overrides-only through `loosens`, so a .env line cannot switch it on.
    key: 'EXTRA_HOOKS_MAIN_AGENT_WRITE',
    type: 'string',
    default: 'off',
    description: 'A fő ügynök írhatja-e a telepítés-helyi plusz hookokat (store/extra-hooks.json és a local-hooks/ mappa; MAINEXTRAHOOKS1123). Kikapcsolva (alapértelmezés) mindkettőt csak a gazda írja kézzel, a db-write-gate a fő ügynöknek is tiltja. Bekapcsolva (on) a fő ügynök a gazda kérésére maga teszi be a bejegyzést és a szkriptet; sub-ügynök egyik állásban sem írhatja. Amíg be van kapcsolva, a dashboard a fájlból csak kapu jellegű bejegyzést tölt be (PreToolUse és PostToolUse, "scope": "main" nélkül), a többit kihagyja és naplózza, és a fájl vagy egy local-hooks/ fájl minden változásáról biztonsági értesítést küld a gazdának. Az értesítés kikapcsolt állásban is megy. Bekapcsolni csak bejelentkezett gazda-session vagy teljes jogú eszközkulcs tudja (a közös tokennel nem, mert azt minden ügynök birtokolja), vagy a store/config-overrides.json kézi szerkesztése. A kikapcsolás a fájl addigi tartalmát a gazdáé teszi: előtte nézd át. A változás a következő sub-ügynök-indításkor és a dashboard indulásakor lép életbe. Alapból KI.',
    module: 'agents',
    secret: false,
    requiresRestart: false,
    validate: (v: string) => (['on', 'off'].includes(v.trim().toLowerCase()) ? null : 'on vagy off'),
    // Switching it ON lets an agent write code that runs in every sub-agent's session: that needs the owner's session.
    loosens: (oldValue: string, newValue: string) => oldValue.trim().toLowerCase() !== 'on' && newValue.trim().toLowerCase() === 'on',
  },
  {
    // TEAMSAPPROVECARD1118 (Samu D3): one more way to approve, so off by default and switching it on needs the owner.
    key: 'APPROVAL_TEAMS_CARDS',
    type: 'string',
    default: 'off',
    description: 'Teams-kártyás jóváhagyás (TEAMSAPPROVECARD1118): bekapcsolva (on) a levélküldés (email_send) jóváhagyás-kérése kártyaként megy a gazda Teams 1:1 chatjébe a bottal, Jóváhagyom / Elutasítom gombbal. A kártyát a szerver állítja össze a tárolt borítékból (címzett, másolat, a levél szövege), és a kattintást a szerver maga ellenőrzi (Microsoft által aláírt csatorna-token, a bot tenantja, a gazda azonosítója, az elküldött kártya, egyszeri kód); az ügynök nincs az úton. Csak kifejezett TEAMS_OWNER_AAD_OBJECT_ID mellett, és csak olyan levélre, amelynek borítéka a horgonnyal egyezik; minden más kérés a dashboardon dől el. A Teams-plugin 0.3.2 utáni változata kell hozzá. Alapból KI.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    validate: (v: string) => (['on', 'off'].includes(v.trim().toLowerCase()) ? null : 'on vagy off'),
    loosens: (oldValue: string, newValue: string) => oldValue.trim().toLowerCase() !== 'on' && newValue.trim().toLowerCase() === 'on',
  },
  {
    // TEAMSAPPROVECARD1118 (Samu D2): whose click approves. The plugin allowlist's single entry is an alert target only,
    // never the approver, so this is explicit, and ANY change needs the owner's session (as SLACK_OWNER_USER_ID).
    key: 'TEAMS_OWNER_AAD_OBJECT_ID',
    type: 'string',
    default: '',
    description: 'A gazda Microsoft Entra objektum-azonosítója (GUID, pl. 6f1c2d3e-0000-4000-8000-000000000001). Ha a Teams-kártyás jóváhagyás be van kapcsolva, csak az ő kattintása dönt. Üresen a kártyás jóváhagyás nem működik (a döntés a dashboardon marad). A Teams-plugin párosítási listája (allowlist.json) ehhez nem elég: ott a riasztások címzettje áll, nem a jóváhagyóé.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    validate: (v: string) => (v.trim() === '' || /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(v.trim())
      ? null
      : 'Entra objektum-azonosító (GUID) kell, pl. 6f1c2d3e-0000-4000-8000-000000000001. / An Entra object id (GUID) is required.'),
    loosens: (oldValue: string, newValue: string) => oldValue.trim().toLowerCase() !== newValue.trim().toLowerCase(),
  },
  {
    // APPROVALTGBOT1128: one more way to approve (agent_create on Telegram, with a separate bot), so off by default and
    // switching it on needs the owner's session.
    key: 'APPROVAL_TELEGRAM_BOT',
    type: 'string',
    default: 'off',
    description: 'Telegramos jóváhagyás külön bottal (APPROVALTGBOT1128): bekapcsolva (on) az ügynök-létrehozás (agent_create) jóváhagyás-kérése egy KÜLÖN jóváhagyó bottal megy a gazda privát Telegram-chatjébe, Jóváhagyom / Elutasítom gombbal. A szöveget a szerver állítja össze a tárolt specifikációból, és a gomb megnyomását a szerver maga olvassa ki a jóváhagyó bot tokenjével (a gazda azonosítója, a privát chat, a kiküldött és nem szerkesztett üzenet, egyszeri kód); az ügynök nincs az úton. Kell hozzá: egy új bot a BotFathernél (nem a fő bot: annak üzeneteit a csatorna-plugin olvassa), a tokenje a vaultban "approval-telegram-bot-token" néven, a gazda egyszer írjon a botnak (/start), és az APPROVAL_TELEGRAM_OWNER_ID. Minden más kérés a régi úton marad. Alapból KI.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    validate: (v: string) => (['on', 'off'].includes(v.trim().toLowerCase()) ? null : 'on vagy off'),
    loosens: (oldValue: string, newValue: string) => oldValue.trim().toLowerCase() !== 'on' && newValue.trim().toLowerCase() === 'on',
  },
  {
    // APPROVALTGBOT1128: whose click approves on the approval bot. Explicit (the channel allowlist's first entry is a
    // delivery guess, never an approver), and ANY change needs the owner's session (as TEAMS_OWNER_AAD_OBJECT_ID).
    key: 'APPROVAL_TELEGRAM_OWNER_ID',
    type: 'string',
    default: '',
    description: 'A gazda Telegram-felhasználói azonosítója (pozitív szám, a saját chated száma) a telegramos jóváhagyáshoz (APPROVAL_TELEGRAM_BOT): a jóváhagyó bot csak neki küldi a kérést, és csak az ő gombnyomása dönt. Üresen a telegramos jóváhagyás nem működik (a döntés a dashboardon marad). Az ALLOWED_CHAT_ID és a fő bot párosítási listája ehhez nem elég: ott a címzett áll, nem a jóváhagyó.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    validate: (v: string) => (v.trim() === '' || /^[1-9][0-9]{0,19}$/.test(v.trim())
      ? null
      : 'Pozitív Telegram-felhasználói azonosító kell (a saját chated száma); csoport (negatív szám) nem lehet. / A positive Telegram user id is required (your own chat number); a group (a negative number) is not allowed.'),
    loosens: (oldValue: string, newValue: string) => oldValue.trim() !== newValue.trim(),
  },
  {
    key: 'SCHEDULED_DELIVERY_CHANNEL',
    type: 'string',
    default: '',
    description: 'Hova menjen a fő ágens ütemezett feladatainak eredménye, "<csatorna>:<chat id>" alakban (csatorna: telegram, slack, discord, googlechat, teams), pl. "slack:D0123456789", vagy "gromzo:owner": a gazda beszélgetése a fő ágenssel a Gromzóban. Üresen (alapértelmezés) a fő ágens saját csatornája marad. Az al-ágensek feladataira nem hat, és az a feladat, amelyik saját chatet vagy "none"-t ad meg, megtartja. Ha a cél nem Telegram, és ott a küldés nem megy, a gazda Telegram-chatje (ALLOWED_CHAT_ID) a tartalék. Hibás érték esetén nincs felülírás, csak naplóbejegyzés.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    // Where the main agent's scheduled results go: any change re-routes them, so it is overrides-only and a .env line
    // never counts (ENVRELAXGATE1104 follow-up, Samu 68119).
    loosens: (oldValue: string, newValue: string) => oldValue.trim() !== newValue.trim(),
  },
  {
    key: 'USAGE_LIMIT_NOTICE_ROUTE',
    type: 'string',
    default: 'both',
    valueSet: ['both', 'owner', 'main'],
    description: 'Hová menjen az ütemező jelzése, ha egy ügynök sessionje kifogyott a keretből (usage-limit). both (alapértelmezés): a gazda privát chatje ÉS a fő ágens is megkapja; a fő ágens példányában nincs képernyő-szöveg, csak az ügynök neve és a tény. owner: csak a gazda chatje (a régi út). main: csak a fő ágens; ha az üzenet nem írható be, a gazda chatje kapja. Ha maga a fő ágens fogyott ki, mindig a gazda chatje kapja. Azonnal hat, újraindítás nélkül. A main értéket csak a gazda állíthatja be (felülírás-kulcs); a .env-ben álló main nem hat.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    // Moving to 'main' takes the notice away from the owner, so only the owner may do it and a .env line 'main'
    // is ignored (overrides-only, ENVRELAXGATE1104).
    loosens: (oldValue: string, newValue: string) => oldValue.trim().toLowerCase() !== 'main' && newValue.trim().toLowerCase() === 'main',
  },
  {
    // ISSUE2556X (marveen#2556): with two paired DMs and the installer's ALLOWED_CHAT_ID=0 the alert resolver refuses
    // to guess, and every system alert was lost. This names the chat outright. Delivery only: it never makes anyone
    // the owner (the command gate and the ledger keep ALLOWED_CHAT_ID / the sole DM entry), and the memory key stays
    // ALLOWED_CHAT_ID.
    key: OWNER_ALERT_CHAT_KEY,
    type: 'string',
    default: '',
    description: 'Hova menjenek a rendszer-riasztások és a gazdának szóló értesítések (kvóta, lemez, beragadt munkamenet, biztonsági esemény, ütemezett feladat hibája, napi napló), a beállított csatornán (CHANNEL_PROVIDER) belül a gazda SZEMÉLYES chatjének azonosítójával: Telegramon a saját chated pozitív száma, Slacken a DM (D...) vagy a felhasználód (U...) azonosítója, Discordon a DM-csatornád azonosítója (ott az alakból nem látszik, hogy DM-e). Csoport vagy csatorna nem lehet, mert ott a riasztásokat és a jóváhagyások szövegét mindenki látná. Üresen (alapértelmezés) a mostani szabály marad: az ALLOWED_CHAT_ID, vagy ha az nincs beállítva, az egyetlen párosított DM. Akkor kell, ha a fő bothoz több ember is párosítva van, és az ALLOWED_CHAT_ID nincs kitöltve: ilyenkor a rendszer nem találgat, és e nélkül a riasztás elveszik. Csak a kézbesítést állítja: senkit nem tesz gazdává, a parancsok és az emlékek változatlanok.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    // the provider's own shape, read from the install .env as config.ts reads CHANNEL_PROVIDER (this module may not
    // import config.ts); a wrong shape is refused here, never stored and silently ignored later
    validate: (v: string) => alertChatFormatError(alertChatProviderOf(readEnvFile(['CHANNEL_PROVIDER'])['CHANNEL_PROVIDER']), v),
    // Where the owner's alerts go: any change re-routes them (a security alert included), so it is overrides-only and
    // a .env line never counts, as SCHEDULED_DELIVERY_CHANNEL (Samu 71763).
    loosens: (oldValue: string, newValue: string) => oldValue.trim() !== newValue.trim(),
  },
  {
    // OWNERCC1204: on a handed-over install the person who built it is often still the only one who can fix a stuck
    // session or an expired token, but every resolver answers with exactly ONE chat, so naming the new owner as the
    // alert target silently cuts off everyone who can act. This copies the ALERT -- and only the alert -- to named
    // second readers. Delivery only, like the key above: it makes nobody the owner, and the approval REQUEST is
    // deliberately not copied (owner-chat.ts ownerAlertCcChatIds).
    key: OWNER_ALERT_CC_KEY,
    type: 'string',
    default: '',
    description: 'Kik kapjanak MASOLATOT a rendszer-riasztasokrol (kvota, lemez, beragadt munkamenet, biztonsagi esemeny), a sajat chatjuk azonositojaval, vesszovel elvalasztva. Akkor kell, ha a gepet atadtad valaki masnak, de muszaki baj eseten neked is latnod kell: az elsodleges cimzett marad az, akit az OWNER_ALERT_CHAT_ID vagy a regi szabaly megad, a felsoroltak pedig masolatot kapnak. Csoport vagy csatorna itt sem lehet, ugyanazzal az alakkal, mint az OWNER_ALERT_CHAT_ID. Uresen (alapertelmezes) semmilyen masolat nem megy, minden pontosan ugy mukodik, mint eddig. Csak a kezbesitest allitja: senkit nem tesz gazdava, a chat-parancsokat es a jovahagyasi dontest nem adja meg, es a jovahagyasi KERESROL szandekosan nem kuld masolatot.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    // Every entry must be a PERSONAL chat of the install's provider, the same shape as the key above. One bad entry
    // refuses the whole value here, at the gate, rather than being dropped silently at send time.
    validate: (v: string) => {
      const provider = alertChatProviderOf(readEnvFile(['CHANNEL_PROVIDER'])['CHANNEL_PROVIDER'])
      for (const part of v.split(',')) {
        if (part.trim() === '') continue
        const err = alertChatFormatError(provider, part)
        if (err) return err
      }
      return null
    },
    // A second reader of every security alert: any change is a routing change, so it is overrides-only exactly as
    // OWNER_ALERT_CHAT_ID, and a .env line never counts.
    loosens: (oldValue: string, newValue: string) => oldValue.trim() !== newValue.trim(),
  },
  {
    key: 'MAIN_AGENT_CONFIG_DIR',
    type: 'string',
    default: '',
    // SECSZIVEK1007: the same path rules as an agent's claudeConfigDir and a
    // plan's configDir (expandAndValidateConfigDir); the value reaches the
    // channels launch command. Empty = unset, allowed.
    validate: (v) => (v.trim() === '' || expandAndValidateConfigDir(v, homedir()) !== null
      ? null
      : 'Érvénytelen könyvtár: csak betű, szám és a _ . / ~ - karakterek, ".." nélkül, a ~ csak az elején (~/...).'),
    description: 'A fő channels-agent explicit CLAUDE_CONFIG_DIR-je (pl. ~/.claude-bot). Akkor kell, ha a botnak SAJÁT Claude-loginja van, külön a flottáétól: a MAIN_AGENT_ISOLATED_CONFIG erre nem alkalmas, mert az a fleet setup-tokenből hitelesít, tehát a flotta identitását adja a botnak (és token nélkül no-op). Üresen hagyva a fő agent a közös ~/.claude-ot használja (alapértelmezés). Ha a megadott könyvtár nem létezik, a beállítás no-op és figyelmeztetést logol. Elsőbbséget élvez a MAIN_AGENT_ISOLATED_CONFIG-gal szemben. A módosítás a channels session újraindításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
  },
  // The opt-in switches below are boot-time consts in src/config.ts
  // (cfg(): config-overrides.json > .env), so a value saved here takes effect
  // only after the dashboard restarts. Default '0' matches config.ts, where an
  // unset key resolves to false.
  {
    key: 'SUBAGENT_INBOX_TEE',
    type: 'boolean',
    default: '0',
    description: 'Telegramos sub-agentek bejövő üzeneteinek lemezre tükrözése (inbound-tee). Bekapcsolva a sub-agent a csatorna-plugint egy saját mcp.json-on keresztül, a scripts/channel-inbound-tee.mjs burkolóval tölti be (--channels helyett), és minden bejövő üzenet a <state>/inbox-pending.jsonl fájlba is kerül, ahonnan a channel-inbox-drain hook a következő körbe húzza be. Ez a bejövő üzenetek tartalmát lemezre írja. A fő agentre és a nem Telegramos agentekre nem vonatkozik. Alapértelmezés: kikapcsolva (változatlan --channels út). A SUBAGENT_TELEGRAM_WAKE_ENABLED csak ezzel együtt csinál bármit. A módosítás a dashboard újraindítása után, és agentenként a sub-agent következő indításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'SUBAGENT_TELEGRAM_WAKE_ENABLED',
    type: 'boolean',
    default: '0',
    description: 'A message-router felébreszti azt a tétlen Telegramos sub-agentet, akinek a <state>/inbox-pending.jsonl fájljában beragadt bejövő üzenet van, hogy a drain hook behúzza őket. Csak SUBAGENT_INBOX_TEE=1 mellett van hatása: anélkül nem keletkezik inbox-fájl, és a figyelő no-op. Alapértelmezés: kikapcsolva. A módosítás a dashboard újraindításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'WORKER_AUTOUPDATE',
    type: 'boolean',
    default: '0',
    description: 'Egyetlen kijelölt Claude Code frissítő. Alapból minden indított claude DISABLE_AUTOUPDATER=1-gyel fut, hogy két session ne írja egyszerre a közös telepítést. Bekapcsolva PONTOSAN egy session, a lassú worker indul nélküle, és natív telepítésen naprakészen tartja a Claude Code-ot; a gyors worker, a channels session és a sub-agentek továbbra is rögzítve maradnak. npm-es telepítésen hatástalan (ott a channels.sh claude_ensure frissít). A futó sessionök a régi verzión maradnak, az újat a következő indításukkor veszik fel. A módosítás a dashboard újraindítása után, a lassú worker következő indításakor lép életbe.',
    module: 'agents',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'VOICE_TRANSCRIBE_INBOUND',
    type: 'boolean',
    default: '0',
    description: 'Telepítés-szintű alapértelmezés a bejövő hangüzenetek átiratához a text módú ügynököknél. Bekapcsolva minden olyan text módú ügynöknél helyi faster-whisper átirat készül, amelynek az agent-config.json-jában nincs voice.transcribeInbound beállítás (az ügynökönkénti érték felülírja ezt). A voice/auto módú ügynököknél az átirat ettől függetlenül mindig elkészül. Hangüzenetenként CPU-időbe kerül. Alapértelmezés: kikapcsolva. A módosítás a dashboard újraindításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
  },
  {
    // #3462: the faster-whisper device and compute type of the hangüzenet-átirat (scripts/voice/_vtools.py checks
    // the same closed lists; an unknown value falls back to the default there too).
    key: 'MARVEEN_WHISPER_DEVICE',
    type: 'string',
    default: 'cpu',
    description: 'A hangüzenet-átirat (faster-whisper) eszköze: cpu, cuda vagy auto. A cuda egy NVIDIA GPU-t használ; ehhez a gépen a CUDA-könyvtáraknak elérhetőnek kell lenniük, különben az átirat elmarad. Ismeretlen értékre a cpu marad. Alapértelmezés: cpu, a korábbi viselkedés. A hangcsatorna-démon (Discord) ettől függetlenül CPU-n marad. A módosítás a dashboard újraindításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
    valueSet: ['cpu', 'cuda', 'auto'],
  },
  {
    key: 'MARVEEN_WHISPER_COMPUTE_TYPE',
    type: 'string',
    default: 'int8',
    description: 'A hangüzenet-átirat (faster-whisper) számítási típusa, a CTranslate2 nevei szerint. GPU-n tipikusan int8_float16 vagy float16. Ismeretlen értékre az int8 marad. Alapértelmezés: int8, a korábbi viselkedés. A módosítás a dashboard újraindításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
    valueSet: ['default', 'auto', 'int8', 'int8_float32', 'int8_float16', 'int8_bfloat16', 'int16', 'float16', 'float32', 'bfloat16'],
  },
  {
    key: 'TELEGRAM_TOPICS_ENABLED',
    type: 'boolean',
    default: '0',
    description: 'Telegram-témák: ha a bot privát chatjében témák vannak, a válasz abba a témába megy, ahonnan az üzenet jött, és a gépelés-jelzés is ott látszik. Bekapcsolva a csatorna-indítás egy kiegészítést tesz a Telegram plugin forrására (scripts/patch-telegram-plugin.py), ami a bejövő üzenet téma-azonosítóját átadja az ügynöknek, és a reply toolt témába küldésre is képessé teszi; kikapcsolva a kiegészítést leveszi, és a plugin pontosan a mai. A privát chatben a témákat a BotFather-ben kell bekapcsolni. A riasztások, a jóváhagyás-kérések és a többi rendszerüzenet ettől függetlenül téma nélkül megy ki. Alapértelmezés: kikapcsolva. A módosítás a csatorna következő indításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'TELEGRAM_REPLY_BUTTONS',
    type: 'boolean',
    default: '1',
    description: 'Válasz-gombok a Telegramon: bekapcsolva az ügynök egy kérdés alá egy koppintással választható gombokat tehet (a reply tool buttons mezője). Kikapcsolva egy ügynök sem küld gombot: a nem üres buttons listát a csatorna eldobja, az üzenet gombok nélkül megy ki, és az ügynök a válaszban figyelmeztetést kap, hogy a választást sima szövegben kérje. Az üres lista ekkor is leveszi a korábban fent ragadt billentyűzetet. A kapcsolót a csatorna-indítás a Telegram plugin forrására teszi (scripts/patch-telegram-plugin.py). Alapértelmezés: bekapcsolva. A módosítás a csatorna következő indításakor lép életbe; a már futó ügynökök a saját újraindításukig a régi viselkedéssel futnak.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
  },
  {
    // TELEGRAM_REPLY_BUTTONS_MAX_AGE_HOURS (owner request, 2026-11-08): a tap on a button of an old question
    // delivers nothing. Baked into the plugin source by scripts/patch-telegram-plugin.py at the channel start.
    key: 'TELEGRAM_REPLY_BUTTONS_MAX_AGE_HOURS',
    type: 'int',
    default: 0,
    min: 0,
    max: 8760,
    description: 'Válasz-gombok lejárata órában. Ha be van állítva (például 24), egy ennél régebbi kérdés gombjára koppintás nem jut el az ügynökhöz: a felugró üzenet azt kéri, hogy a választ írd be, és a kérdés gombjai helyére egyetlen „⏱ Lejárt, írd be a választ” gomb kerül. A kor a kérdés elküldési idejétől számít, így a plugin újraindítása után is érvényes. 0 = a gombok nem járnak le (a mai működés). A beállítást a csatorna-indítás a Telegram plugin forrására teszi (scripts/patch-telegram-plugin.py). Alapértelmezés: 0. A módosítás a csatorna következő indításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
  },
  {
    // TELEGRAM_REACTIONS_ENABLED (owner request, 2026-11-09): the owner's emoji reactions reach the agent. Baked into
    // the plugin source by scripts/patch-telegram-plugin.py at the channel start (the tgreact1119 patch).
    key: 'TELEGRAM_REACTIONS_ENABLED',
    type: 'boolean',
    default: '0',
    description: 'Telegram-reakciók továbbítása: bekapcsolva ha a párosított tulajdonos a privát chatben egy üzenetre emoji-reakciót tesz, az ügynök megkapja „(reaction 👍)” alakban, a reagált üzenet azonosítójával, és ha az ügynök küldte a plugin indulása óta, egy rövid kivonatával. Csak a hozzáadott reakció megy tovább, a levétel nem. Minden reakció egy újabb kör az ügynöknek, ezért alapból ki van kapcsolva. A kapcsolót a csatorna-indítás a Telegram plugin forrására teszi (scripts/patch-telegram-plugin.py). Alapértelmezés: kikapcsolva. A módosítás a csatorna következő indításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
  },
  {
    // DCEXT1111: Marveen's version of the Discord plugin (vendor/discord-plugin) over the official one. Off puts the
    // official file back, and with it the official permission relay that asks EVERY paired DM: a loosening.
    key: 'DISCORD_PLUGIN_EXT',
    type: 'boolean',
    default: '1',
    description: 'A Marveen Discord-kiegészítései (vendor/discord-plugin): válasz-gombok, eszköz-jóváhagyás csak a gazdától (DISCORD_OWNER_USER_ID), a párosított DM-ek újraindítás után is elérhetők, hangüzenet-jelölés, kiesett üzenetek pótlása (DISCORD_BACKFILL), szál nyitása és lapozás a régebbi üzenetek között. Bekapcsolva a csatorna-indítás a Discord plugin forrását a Marveen-változatra cseréli, de csak akkor, ha a telepített plugin pontosan az ismert verzió; egy plugin-frissítés után a hivatalos plugin fut, és a napló egy sorban jelzi. Kikapcsolva a csatorna következő indításakor a hivatalos plugin áll vissza változatlanul. Alapértelmezés: bekapcsolva. A kikapcsoláshoz a gazda kell.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
    loosens: (oldValue: string, newValue: string) => ['1', 'true', 'yes', 'on'].includes(oldValue.trim().toLowerCase()) && !['1', 'true', 'yes', 'on'].includes(newValue.trim().toLowerCase()),
  },
  {
    // DCEXT1111: the twin of TELEGRAM_OWNER_USER_ID for the Discord permission relay. Never the first of several DMs.
    key: 'DISCORD_OWNER_USER_ID',
    type: 'string',
    default: '',
    description: 'A gazda Discord-felhasználói azonosítója (17-20 jegyű szám, a bejövő üzenetek user_id mezője): csak ő kapja meg Discordon az eszköz-jóváhagyás kérését, és csak az ő gombja vagy "yes <kód>" válasza dönt. Üresen a fő bot egyetlen párosított DM-je a gazda; ha több DM van párosítva, a rendszer nem találgat: a jóváhagyás-kérés nem megy ki Discordra (a terminálban marad), amíg ezt be nem állítod. Beállítva a dashboard parancsai (/status, /usage...) Discord slash-parancsként is elérhetők, csak a bottal folytatott DM-ben és csak neki (az egyetlen-DM tartalék itt nem számít); Discordról csak az olvasó parancsok futnak. A csatorna következő indításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
    validate: (v: string) => (v.trim() === '' || /^[1-9][0-9]{16,19}$/.test(v.trim())
      ? null
      : 'Discord-felhasználói azonosító kell (17-20 jegyű szám). / A Discord user id is required (a 17-20 digit number).'),
    // who approves a tool from Discord: ANY change needs the owner's session, as TELEGRAM_OWNER_USER_ID
    loosens: (oldValue: string, newValue: string) => oldValue.trim() !== newValue.trim(),
  },
  {
    key: 'DISCORD_BACKFILL',
    type: 'boolean',
    default: '1',
    description: 'Kiesett Discord-üzenetek pótlása (csak DISCORD_PLUGIN_EXT mellett): ha a Discord plugin állt (újraindulás, kiesés), induláskor a párosított DM-ekből és az engedélyezett csatornákból behozza az azóta jött üzeneteket, csatornánként legfeljebb 50-et és legfeljebb 24 órára visszamenőleg, ugyanazzal a hozzáférés-ellenőrzéssel, "pótolt" jelöléssel. Legfeljebb 10 percenként egyszer fut, így egy újraindulás-hurok sem terheli a Discordot. Alapértelmezés: bekapcsolva. A csatorna következő indításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
  },
  {
    // DCEXT1111 B1: per-channel extras for the Discord overlay. Not in access.json: `/discord:access group add`
    // rewrites a channel's object there. Any change can widen who may talk to the agent: owner only.
    key: 'DISCORD_CHANNEL_POLICY',
    type: 'string',
    default: '',
    description: 'Discord csatornánkénti kiegészítések (csak DISCORD_PLUGIN_EXT mellett), JSON: {"<csatorna-ID>": {"allowRoles": ["<szerep-ID>", ...], "history": true, "autoThread": true}}. A "history": true (alapból ki) a botnak szóló üzenet elé teszi, amit a csatornában a bot utolsó üzenete óta írtak (legfeljebb 20, csak az írásra jogosultaktól). Az "autoThread": true (alapból ki) a botnak szóló üzenetre szálat nyit, és a válasz abba megy. Ha egy csatornához szerepek vannak megadva, ott az írhat a botnak, aki a csatorna engedélyezett felhasználói között van, VAGY rendelkezik valamelyik szereppel (üres felhasználói lista mellett csak a szerep birtokosai). Az eszköz-jóváhagyás ettől független, az mindig csak a gazdáé. A hibás JSON-t a csatorna-indítás egy sorral jelzi és figyelmen kívül hagyja. A csatorna következő indításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
    validate: (v: string) => {
      const t = v.trim()
      if (t === '') return null
      let o: unknown
      try {
        o = JSON.parse(t)
      } catch {
        return 'Érvénytelen JSON. / Invalid JSON.'
      }
      if (!o || typeof o !== 'object' || Array.isArray(o)) return 'JSON-objektum kell. / A JSON object is required.'
      // The plugin drops anything that is not a Discord id, and the channel then falls back to the old rule:
      // say so on save instead (a role NAME is the usual mistake).
      for (const [ch, v] of Object.entries(o as Record<string, unknown>)) {
        if (!DISCORD_SNOWFLAKE_RE.test(ch)) return `Nem Discord csatorna-ID: ${JSON.stringify(ch)}. / Not a Discord channel id: ${JSON.stringify(ch)}.`
        if (!v || typeof v !== 'object' || Array.isArray(v)) return `${ch}: JSON-objektum kell. / ${ch}: a JSON object is required.`
        // The overlay honours only a literal true and ignores unknown keys: a typo ("histroy") or "true" would
        // be saved and silently do nothing.
        for (const [k, flag] of Object.entries(v as Record<string, unknown>)) {
          if (k === 'allowRoles') continue
          if (!DISCORD_CHANNEL_POLICY_FLAGS.includes(k)) {
            return `${ch}: ismeretlen kulcs: ${JSON.stringify(k)} (ismert: allowRoles, ${DISCORD_CHANNEL_POLICY_FLAGS.join(', ')}). / ${ch}: unknown key ${JSON.stringify(k)} (known: allowRoles, ${DISCORD_CHANNEL_POLICY_FLAGS.join(', ')}).`
          }
          if (typeof flag !== 'boolean') return `${ch}.${k}: true vagy false kell (idézőjel nélkül). / ${ch}.${k}: true or false is required (no quotes).`
        }
        if (!('allowRoles' in v)) continue
        const roles = (v as { allowRoles: unknown }).allowRoles
        if (!Array.isArray(roles)) return `${ch}.allowRoles: lista kell. / ${ch}.allowRoles: a list is required.`
        for (const r of roles) {
          if (typeof r !== 'string' || !DISCORD_SNOWFLAKE_RE.test(r)) {
            return `${ch}.allowRoles: nem Discord szerep-ID (a szerep ID-ja kell, nem a neve): ${JSON.stringify(r)}. / ${ch}.allowRoles: not a Discord role id (the role's id, not its name): ${JSON.stringify(r)}.`
          }
        }
      }
      return null
    },
    loosens: (oldValue: string, newValue: string) => oldValue.trim() !== newValue.trim(),
  },
  {
    // DCEXT1111 G2 (Zoli 2026-11-11): the only writing Discord admin tools. Delete and role changes are not built.
    // Switching it on lets the agent act on the server: owner only.
    key: 'DISCORD_ADMIN_ACTIONS',
    type: 'string',
    default: '',
    description: 'Írási jogú Discord-eszközök (csak DISCORD_PLUGIN_EXT mellett). Egyetlen érték van: "pin" -- ekkor az ágens kitűzhet és levehet egy üzenetet (pin_message, unpin_message), csak az engedélyezett csatornákban. Üresen ezek az eszközök nem is látszanak az ágens számára. Üzenet törlése és szerep-módosítás nincs, és nem is kapcsolható be. A csatorna következő indításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
    validate: (v: string) => {
      const words = v.trim().toLowerCase().split(/[\s,]+/).filter(Boolean)
      return words.every(w => w === 'pin') ? null : 'Csak "pin" adható meg (vagy üres). / Only "pin" is allowed (or empty).'
    },
    loosens: (oldValue: string, newValue: string) => oldValue.trim() !== newValue.trim(),
  },
  {
    // DISCORDVOICE1204: Discord voice channels (vendor/discord-plugin/<ver>/overlay/marveen-voice.ts). Off by
    // default; on, the bot listens to paired members in voice channels: switching it on is the owner's call.
    key: 'DISCORD_VOICE',
    type: 'boolean',
    default: '0',
    description: 'Discord hangcsatorna (csak DISCORD_PLUGIN_EXT mellett, előfeltétel: scripts/install-voice.sh DISCORD_VOICE_DEPS=1-gyel). Bekapcsolva a bot belép egy engedélyezett hangcsatornába, a párosított (allowFrom) tagok beszédét helyben leírja (faster-whisper), és ha a mondatban elhangzik a neve (DISCORD_VOICE_WAKE_WORD), a leirat üzenetként jut az ágenshez; az ágens válasza a hangcsatorna csevegőjébe íródik és el is hangzik (Piper). Más beszélők hangját nem fogadja, hang nem kerül lemezre. Alapértelmezés: kikapcsolva. A bekapcsoláshoz a gazda kell; a csatorna következő indításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
    loosens: (oldValue: string, newValue: string) => !['1', 'true', 'yes', 'on'].includes(oldValue.trim().toLowerCase()) && ['1', 'true', 'yes', 'on'].includes(newValue.trim().toLowerCase()),
  },
  {
    key: 'DISCORD_VOICE_CHANNELS',
    type: 'string',
    default: '',
    description: 'Hangcsatornák (azonosítók, vesszővel), ahová a bot magától belép, amíg egy párosított tag bent van; az utolsó kilépése után 30 másodperccel kilép. A csatornának a Discord-hozzáférésben is engedélyezettnek kell lennie (/discord:access group add <azonosító>). Üresen nincs automatikus belépés, csak kézzel (voice_join eszköz, ha a gazda bent ül). Csak DISCORD_VOICE mellett. A csatorna következő indításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
    validate: (v: string) => (v.trim().split(/[\s,]+/).filter(Boolean).every(w => /^[0-9]{15,20}$/.test(w))
      ? null
      : 'Csak Discord-csatornaazonosítók, vesszővel elválasztva. / Discord channel ids only, comma-separated.'),
    loosens: (oldValue: string, newValue: string) => oldValue.trim() !== newValue.trim(),
  },
  {
    key: 'DISCORD_VOICE_WAKE_WORD',
    type: 'string',
    default: '',
    description: 'A név, amire a bot a hangcsatornában válaszol: a leirat csak akkor jut az ágenshez, ha a mondatban elhangzik (kis- és nagybetű, ékezet és rag nem számít, a beszédfelismerés kisebb elírásait is elfogadja). Üresen a BOT_NAME első szava. "off" értékkel kikapcsolható, ekkor minden párosított beszélő minden mondata továbbmegy. A név nélküli mondat szövegét a bot nem naplózza. Csak DISCORD_VOICE mellett. A csatorna következő indításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
    validate: (v: string) => (v.trim() === '' || (v.trim().length <= 40 && /^[\p{L} ]+$/u.test(v.trim()))
      ? null
      : 'Csak betűk és szóköz, legfeljebb 40 karakter (vagy "off"). / Letters and spaces only, at most 40 characters (or "off").'),
    loosens: (oldValue: string, newValue: string) => oldValue.trim() !== newValue.trim(),
  },
  {
    key: 'DISCORD_VOICE_TTS_VOICE',
    type: 'string',
    default: 'hu_HU-anna-medium',
    description: 'A Piper-hang neve, amivel a bot a hangcsatornában beszél (a scripts/install-voice.sh által telepített hangok közül, pl. hu_HU-anna-medium vagy hu_HU-imre-medium). Csak DISCORD_VOICE mellett. A csatorna következő indításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
    validate: (v: string) => (v.trim() === '' || /^[A-Za-z0-9_-]{1,64}$/.test(v.trim())
      ? null
      : 'Hangmodell-név kell (betű, szám, _ és -). / A voice model name is required (letters, digits, _ and -).'),
  },
  {
    key: 'DISCORD_VOICE_END_SILENCE_MS',
    type: 'int',
    default: 800,
    min: 500,
    max: 5000,
    description: 'Ennyi ezredmásodperc csend zár le egy beszéd-darabot a hangcsatornában (500-5000); a darab leírása ekkor rögtön elindul. A forduló (amit az ágens egyben kap) csak e csend és a DISCORD_VOICE_MERGE_MS összege után zárul, ha addig nem jött újabb beszéd (alapból 800 + 2200 = 3 s). Csak DISCORD_VOICE mellett. A csatorna következő indításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'DISCORD_VOICE_MERGE_MS',
    type: 'int',
    default: 2200,
    min: 0,
    max: 10000,
    description: 'Ha a beszélő egy mondatvégi csend után ennyi ezredmásodpercen belül újra megszólal, a darabok egy üzenetként jutnak az ágenshez (a gondolkodási szünet nem vágja ketté a mondatot). A válasz ennyivel később indulhat. 0: nincs összefűzés. Csak DISCORD_VOICE mellett. A csatorna következő indításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'DISCORD_VOICE_BARGE_IN',
    type: 'boolean',
    default: '1',
    description: 'Közbeszólás a hangcsatornában: ha a beszélgetés résztvevője a felolvasás közben megszólal, a felolvasás elhalkul (DISCORD_VOICE_BARGE_DUCK_PCT), és csak akkor áll le, ha a beszédéből a leirat szót ad; zajra vagy szó nélküli hangra visszahangosodik. Kikapcsolva a felolvasás alatti beszéd nem hat a felolvasásra. Csak DISCORD_VOICE mellett. A csatorna következő indításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'DISCORD_VOICE_BARGE_DUCK_PCT',
    type: 'int',
    default: 25,
    min: 0,
    max: 100,
    description: 'A felolvasás hangereje százalékban, amíg a közbeszólás leirata el nem dönti, hogy szó volt-e (0: néma, de nem áll meg; 100: nincs halkítás). Csak DISCORD_VOICE és DISCORD_VOICE_BARGE_IN mellett. A csatorna következő indításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'DISCORD_VOICE_JOIN_NOTICE',
    type: 'string',
    default: '',
    description: 'A szöveg, amit a bot belépéskor a hangcsatornába ír és felolvas; a {name} helyére a bot neve (DISCORD_VOICE_WAKE_WORD) kerül. Egy sor, legfeljebb 300 karakter. Üresen a beépített magyar szöveg. Csak DISCORD_VOICE mellett. A csatorna következő indításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
    validate: (v: string) => (v.length <= 300 && !/[\u0000-\u001f\u007f]/.test(v)
      ? null
      : 'Egy sor, legfeljebb 300 karakter. / One line, at most 300 characters.'),
  },
  {
    // A longer idle limit keeps a conversation (sentences without the name) open longer: that widens, so owner-gated.
    key: 'DISCORD_VOICE_CONVERSATION_IDLE_S',
    type: 'int',
    default: 120,
    min: 15,
    max: 1800,
    description: 'A hangcsatornában a név kimondása beszélgetést nyit az illetővel: amíg nyitva van, a mondatai név nélkül is az ágenshez jutnak. A beszélgetést az ágens zárja, ha a beszélő a nevével elköszön; ennyi másodperc csend után magától is lezárul (15-1800). Csak DISCORD_VOICE mellett. A csatorna következő indításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
    loosens: (oldValue: string, newValue: string) => (parseInt(newValue, 10) || 120) > (parseInt(oldValue, 10) || 120),
  },
  {
    key: 'TELEGRAM_INBOUND_REPLAY_ENABLED',
    type: 'boolean',
    default: '0',
    description: 'Elveszett Telegram-üzenetek pótlása: ha egy csatornás al-ügynök újraindul, a Telegram plugin már a Claude Code kézfogása előtt átveheti az üzenetet, és ilyenkor a Claude Code némán eldobja. A dashboard percenként összeveti az ügynök inbound-evidence naplóját (az utolsó 15 perc) az átirataival, és amit a session sosem kapott meg, azt egyszer, a channel-coordinator keretezésével kézbesíti. Ha az átirat nem olvasható, nem küld semmit. Korlát: a naplót az ügynök saját OS-felhasználója írja, így egy ugyanazzal a felhasználóval futó ügynök vagy szkript is írhat bele, és amit beír, az csatornaüzenetként jut el az ügynökhöz. Az írókapu (db-write-gate) az al-ügynökök eszközhívásaiban a felismert parancsformákat tiltja erre a naplóra, de ez csak szöveg-fék, nem OS-határ: például egy korábban megírt szkriptfájl vagy egy értelmezőben futás közben összerakott útvonal átmegy rajta. Ezért alapból kikapcsolva; akkor kapcsold be, ha az ugyanazzal az OS-felhasználóval futó ügynökökben megbízol. A módosítás a következő percben életbe lép.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'PERMISSION_ALERT_MARKS',
    type: 'string',
    default: '15m,30m,1h,2h,8h,24h',
    description: 'Mikor szóljon a figyelő egy megválaszolatlan engedélykérő dialógusról: vesszővel elválasztott időpontok a dialógus megjelenésétől számítva, például 15m,30m,1h,2h,8h,24h (s = másodperc, m = perc, h = óra, d = nap; a mértékegység nélküli szám perc). Az utolsó érték egyben az ismétlési idő is, az alapértelmezéssel tehát az első nap után naponta egy üzenet megy, amíg a kérdés áll. A 0 első értékként azonnali jelzést jelent. Egy al-ügynök engedélykéréséről a fő ügynök azonnal üzenetet kap; az első érték az ő előnye, utána szól a figyelő neked. Értelmezhetetlen érték esetén az alapértelmezés marad érvényben, és ez a naplóba kerül. Billentyűt a figyelő ilyenkor sosem küld, csak üzen. A módosítás a dashboard újraindításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
  },
  // --- System module ---
  {
    key: 'SCHEDULER_TZ',
    type: 'string',
    default: '',
    description: 'A telepítés időzónája (IANA, pl. Europe/Budapest). EGY zóna vezérli az ütemezést (cron) ÉS minden megjelenített időt (heartbeat, napi napló, memória-címkék). Üresen hagyva a gép saját időzónáját használja. A módosítás a szolgáltatás újraindításakor lép életbe.',
    module: 'system',
    secret: false,
    requiresRestart: true,
    valueSet: ['Europe/London', 'Europe/Budapest', 'UTC', 'Europe/Dublin', 'Europe/Berlin', 'Europe/Bucharest', 'America/New_York'],
  },
  {
    key: 'AGENT_INHERITED_MCP_SERVERS',
    type: 'string',
    default: '',
    description: 'Vesszővel elválasztott MCP-szerver-nevek, amelyeket egy ÚJ ügynök örökölhet (pl. aiam-blog). Minden más kimarad, amíg valaki név szerint oda nem adja. Üresen hagyva az új ügynök semmilyen connectort nem örököl (szűk alapértelmezés). Két helyről örököl: a projekt-gyökér .mcp.json-jából és a közös ~/.claude.json-ból, és a lista mindkettőre vonatkozik. A meglévő ügynöktől semmit nem vesz el. A fő ügynökre nem vonatkozik.',
    module: 'agents',
    secret: false,
    requiresRestart: false,
  },
  // Opt-in, read per start by agent-scaffold.ts (claudeMdCompactEnabled). Off == every CLAUDE.md byte-identical.
  {
    key: 'CLAUDEMD_COMPACT',
    type: 'boolean',
    default: '0',
    description: 'Tömör CLAUDE.md. Bekapcsolva tíz generált szakasz (autonómia, skill-útvonal, AUTH, gyerek-claude, üzenet-lezárás, X-Agent-Id, háttér-mentés, fordított perjel, tényváltozás, a segéd) a CLAUDE.md-ben csak egy rövid szabályt hordoz, a teljes szöveg pedig a mellette álló CLAUDE-details.md-be kerül (ezt a Claude Code nem tölti be magától, az ügynök szükség esetén olvassa el). Kikapcsolva (alapértelmezés) minden szakasz teljes szövege a CLAUDE.md-ben áll, mint eddig. Az ügynökök következő indításakor, a fő ügynöknél a dashboard újraindításakor lép életbe.',
    module: 'agents',
    secret: false,
    requiresRestart: false,
  },
  // Opt-in, read per start by shared-rules-section.ts. Off == every CLAUDE.md byte-identical. ownerGated: the text goes into
  // every agent's CLAUDE.md, so it is an instruction source; the .env line keeps working (unlike `loosens`).
  {
    key: 'CLAUDEMD_SHARED_RULES',
    type: 'boolean',
    default: '0',
    ownerGated: true,
    description: 'Saját, közös szabályszöveg több generált szakasz helyett. Bekapcsolva a telepítés mappájában álló SHARED_RULES.md tartalma abba a CLAUDE.md-be kerül, amelyikben ott áll a "BEGIN GENERATED: shared-rules" és az "END GENERATED: shared-rules" jelölő; a {AGENT} helyére az ügynök azonosítója, a {AGENT_DIR} helyére a mappája kerül. A fájl "<!-- replaces: message-close, pane-at-escape -->" sora mondja meg, mely generált szakaszok helyett áll; ezek teljes szövege a CLAUDE-details.md-ben marad, és a blokk utolsó sora megnevezi a fájlt és a kihagyott szakaszokat. Hat szakasz soha nem váltható ki: autonomy-wiring, system-directive-auth, fleet-auth, evidence-rule, memory-search-label, mcp-list-channel; a nevük a soron figyelmen kívül marad (figyelmeztetés a naplóban). Ha a fájlban egy generált szakasz jelölője áll (BEGIN GENERATED vagy END GENERATED), a blokk a korábbi szövegét tartja meg (figyelmeztetés a naplóban). Kikapcsolva (alapértelmezés) minden generált szakasz a helyén áll. Az ügynök következő indításakor, a fő ügynöknél a dashboard újraindításakor lép életbe.',
    module: 'agents',
    secret: false,
    requiresRestart: false,
  },
  // Opt-in (#1705 maintainer decision, 2026-10-14): read per spawn by
  // agent-scaffold.ts (ytDlpIngestOnly / bashEgressDeny). Off == the generated
  // settings are byte-identical to an install without the switch.
  {
    key: 'YT_DLP_INGEST_ONLY',
    type: 'boolean',
    default: '0',
    description: 'yt-dlp csak a scripts/yt-ingest/yt-ingest.sh izolált lépésén át. Bekapcsolva minden ügynök (a fő ügynök is, ha saját config-könyvtára van) deny-szabályt kap a közvetlen yt-dlp hívásra (yt-dlp, <út>/yt-dlp, python -m yt_dlp), a ytIngest-es profil (researcher) pedig engedélyt a yt-ingest.sh és a yt-read.sh futtatására. Figyelem: a yt-dlp-t közvetlenül hívó skillek ezután megtagadást kapnak. Önmagában nem elég: a yt-ingest.sh csak akkor tölt le, ha a store/egress-allowlist.json binary_egress["yt-dlp"] kulcsa engedi (Linuxon bwrap is kell). Az ügynökök következő indításakor lép életbe.',
    module: 'agents',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'DEFAULT_AGENT_MODEL',
    type: 'string',
    default: DISTRIBUTION_DEFAULT_AGENT_MODEL,
    description: 'Az új ügynökök alapértelmezett modellje, egyben a háttér-worker sessionök modellje. Meglévő ügynökök NEM változnak: akinek az agent-config.json-jában konkrét modell van, az marad. A módosítás a szolgáltatás újraindításakor lép életbe.',
    module: 'agents',
    secret: false,
    requiresRestart: true,
    valueSet: [...AGENT_MODEL_CHOICES],
  },
  {
    key: 'MARVEEN_WORKER_MODEL_FAST',
    type: 'string',
    default: '',
    description: 'A GYORS háttér-worker session modellje. Üresen ugyanaz a lánc dönt, mint a lassú workernél, tehát a beállítás nélkül semmi nem változik. A gyors session rövid, társalgási feladatokat kap, azokra elég egy kisebb modell. A CLI-indíthatósági őr erre is lefut. A módosítás a szolgáltatás újraindításakor lép életbe.',
    module: 'agents',
    secret: false,
    requiresRestart: true,
    valueSet: ['', ...AGENT_MODEL_CHOICES],
  },
  {
    key: 'WORKER_OAUTH_TOKEN_FILE',
    type: 'string',
    default: '',
    description: 'A LASSÚ háttér-worker saját setup-token fájljának ABSZOLÚT útja (a fájlt a tulajdonosa hozza létre, 0600 módban, sk-ant-oat előtaggal; a token értéke SOHA nem ide kerül, csak az út). Üresen a worker a flotta-tokent használja, tehát a beállítás nélkül semmi nem változik. Ha meg van adva, de hibás (nem abszolút út, hiányzó fájl, idegen tulajdonos, 0600-nál szélesebb jog, rossz előtag, vagy a flotta-fájl vagy annak másolata), a worker NEM indul, és NEM esik vissza a flotta-tokenre. A módosítás a szolgáltatás újraindítása után, a worker következő indításakor lép életbe.',
    module: 'agents',
    secret: false,
    requiresRestart: true,
    // WORKEROAUTHFILE review (Dani, 6013480928): a credential source decides whose account the workers run and
    // bill on, so like the network targets (NETTARGETENV1104) any change needs the owner, not the shared token.
    ownerGated: true,
  },
  {
    key: 'WORKER_OAUTH_TOKEN_FILE_FAST',
    type: 'string',
    default: '',
    description: 'A GYORS háttér-worker saját setup-token fájljának ABSZOLÚT útja. Ugyanazok a szabályok, mint a WORKER_OAUTH_TOKEN_FILE-nál: üresen a flotta-token marad, megadva és hibásan a worker nem indul, és nem esik vissza a flotta-tokenre. A módosítás a szolgáltatás újraindítása után, a worker következő indításakor lép életbe.',
    module: 'agents',
    secret: false,
    requiresRestart: true,
    // WORKEROAUTHFILE review (Dani, 6013480928): a credential source decides whose account the workers run and
    // bill on, so like the network targets (NETTARGETENV1104) any change needs the owner, not the shared token.
    ownerGated: true,
  },
  // --- Claude plans module (PR2b/PR2c) ---
  // Gates BOTH POST /api/claude-plans/rotate (returns 409 while off) and the
  // heartbeat script's decision to call it (scripts/claude-plan-rotate-check.ts)
  // -- see docs/superpowers/specs/2026-09-11-claude-key-rotation-design.md
  // sections 6-7. Default OFF: staging verification (live session-restart,
  // the riskiest part of this feature) happens before an operator ever flips
  // this to '1'.
  {
    key: 'CLAUDE_ROTATION_ENABLED',
    type: 'boolean',
    default: '0',
    description: 'Automata Claude-kulcs rotáció: ha a fő agent aktív előfizetése kifogy, automatikusan váltson egy másik regisztrált planre. Előfeltétel: MAIN_AGENT_ISOLATED_CONFIG=1 és legalább 2 regisztrált plan a claude-plans.json-ban. A váltás a fő agent session-jének újraindításával jár. Bekapcsoláskor a 10 percenkénti rotációs heartbeat ütemezés (claude-plan-rotate-check) automatikusan létrejön, ha még nincs; a hiányzó előfeltételeket a Claude plans fül figyelmeztetése mutatja.',
    module: 'claude-plans',
    secret: false,
    requiresRestart: false,
  },
  // Opt-in: the shared fleet token (store/.claude-oauth-token) follows the
  // main agent's rotation. Default OFF -- with it off, a rotation touches the
  // main agent only, exactly as before. Read at rotation time by
  // POST /api/claude-plans/rotate (src/web/claude-plan-fleet-wiring.ts).
  {
    key: 'CLAUDE_ROTATION_FLEET',
    type: 'boolean',
    default: '0',
    description: 'A flotta is kövesse a rotációt: amikor a fő agent egy token-módú planre vált, a közös flotta-token (store/.claude-oauth-token) is erre a plan tokenjére cserélődik (mentéssel), és minden olyan sub-agent újraindul, amely ezt a közös tokent használja. Saját tokenes / saját configDir-os agenteket nem érint. configDir-módú célplannél a flotta-lépés kimarad. Előfeltétel: CLAUDE_ROTATION_ENABLED=1.',
    module: 'claude-plans',
    secret: false,
    requiresRestart: false,
  },
  // On-demand refresh of IDLE plans' 5h/7d usage by the rotation heartbeat
  // (scripts/claude-plan-rotate-check.ts -> refreshIdlePlans). Each probe is a
  // real Messages API call that spends the probed plan's own quota, so it only
  // fires while the ACTIVE plan is near a limit (IDLE_PROBE_GATE in
  // claude-plan-rotation.ts), right before the rotation decision that uses the
  // numbers. With a healthy active plan it costs nothing, hence default ON;
  // this key is the operator's off switch. Independent of
  // CLAUDE_ROTATION_ENABLED.
  {
    key: 'CLAUDE_ROTATION_CHECK_EVERY_MIN',
    type: 'int',
    default: 10,
    min: 1,
    max: 1440,
    description: 'Milyen sűrűn ellenőrzi a dashboard a Claude-plan rotációt (percben). Az ellenőrzés a dashboard háttérfolyamatában fut, ügynök-kör nélkül, így egy kimerült fő ügynök is leváltható. Az első ellenőrzés 2 perccel az indulás után jön. Csak bekapcsolt rotációnál (CLAUDE_ROTATION_ENABLED=1) kérdez le bármit.',
    module: 'claude-plans',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'CLAUDE_PLAN_USAGE_REFRESH',
    type: 'boolean',
    default: '1',
    description: 'Igény szerinti lekérdezés engedélyezése: a rotációs heartbeat a tétlen (épp nem használt) token-módú planek 5 órás és heti keretét CSAK akkor kérdezi le élőben, ha az aktív plan közel jár a határhoz (5 órás keret legalább 80%, vagy heti legalább 85%), közvetlenül a váltási döntés előtt, hogy az friss számokkal dolgozzon. Planenként legfeljebb 30 percenként. Minden lekérdezés egy valódi, minimális API-hívás az adott plan saját keretéből, de amíg az aktív plan rendben van, egyetlen hívás sem történik, ezért alapból BE. Kikapcsolva a tétlen planek utolsó ismert értéke marad érvényben.',
    module: 'claude-plans',
    secret: false,
    requiresRestart: false,
  },
  // QUOTANOTICE1126 (src/web/quota-notice.ts): plan usage notice to the owner. OFF by default (opt-in,
  // see the review on PR #3198); read every minute, no restart. Owner-gated: the owner's alert, and the API calls the per-plan probe
  // makes from each plan's own quota, are the owner's call, not a fleet-token caller's.
  {
    key: 'QUOTA_NOTICE',
    type: 'boolean',
    default: '0',
    description: 'Kvóta-értesítés a tulajdonosnak: ha egy előfizetés 5 órás vagy heti ablaka eléri a QUOTA_NOTICE_PCT küszöböt, egy üzenet megy a tulajdonosi csatornára (melyik előfizetés, hány százalék, mikor töltődik újra). Ablakonként és előfizetésenként egyszer. A számokat a usage-collect ütemezett feladat (alap előfizetés) és a plan-rotáció (megnevezett planek) adja; szám nélküli előfizetésre nem jön értesítés.',
    module: 'claude-plans',
    secret: false,
    requiresRestart: false,
    ownerGated: true,
  },
  {
    key: 'QUOTA_NOTICE_PCT',
    type: 'int',
    default: 90,
    min: 50,
    max: 100,
    description: 'A kvóta-értesítés küszöbe százalékban (QUOTA_NOTICE).',
    module: 'claude-plans',
    secret: false,
    requiresRestart: false,
    ownerGated: true,
  },
  {
    key: 'QUOTA_PLAN_PROBE_MIN',
    type: 'int',
    default: 15,
    min: 5,
    max: 1440,
    description: 'Planenkénti keret-lekérdezés gyakorisága percben: amíg a QUOTA_NOTICE be van kapcsolva, a dashboard a megnevezett, token-módú előfizetések 5 órás és heti keretét ennyi percenként lekérdezi (egy minimális API-hívás az adott előfizetés saját keretéből, kb. 10 token). A plan-rotáció által nemrég mért plant kihagyja; hibánál ritkít (429: négyszeres idő, elutasított token: egy nap). Kikapcsolt értesítésnél egyetlen hívás sincs.',
    module: 'claude-plans',
    secret: false,
    requiresRestart: false,
    ownerGated: true,
  },
  // --- Live voice mode in the app (VOICES2-1204): which provider, which key. Owner-gated: whoever sets these
  // decides whose account hears the owner's conversations. Overrides-only as well (Dani 38092 K1): a `.env` line is
  // a file a process can write without the owner check, and the vault id decides which vault secret is sent to the
  // provider; no install has a `.env` form of these to keep working. ---
  {
    key: 'VOICE_LIVE_PROVIDER',
    type: 'string',
    default: '',
    // GROMZOVOICEPICKER1208: the caption's first three sentences are the owner's approved text, word for word (card
    // 40055, Marveen 93517). A request that names a provider wins over this setting (voice-token.ts pickVoiceProvider).
    description: 'Tartalék szolgáltató. Ha az appban szolgáltatót választasz, a hívás azzal megy, és ez a beállítás nem számít. Csak akkor érvényes, ha az app nem nevez meg szolgáltatót. Üresen az első olyan szolgáltató az alapértelmezett, amelyikhez van beállítás és kulcs. Ha egyikhez sincs, az élő hangmód ki van kapcsolva.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    ownerGated: true,
    overridesOnly: true,
    validate: (v) => (v === '' || /^[a-z0-9][a-z0-9-]{0,31}$/.test(v) ? null : 'Kisbetűs szolgáltató-név kell (betű, szám, kötőjel), vagy üres.'),
  },
  {
    key: 'VOICE_LIVE_ELEVENLABS_AGENT_ID',
    type: 'string',
    default: '',
    description: 'Az ElevenLabs-fiókban létrehozott hang-ügynök azonosítója (agent_...). Üresen az ElevenLabs nem választható az élő hangmódban. Az ügynökön engedélyezni kell a nyelv felülírását (platform_settings.overrides.conversation_config_override.agent.language), mert az app ezzel küldi a hívás nyelvét; enélkül az ElevenLabs a hívást azonnal lezárja.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    ownerGated: true,
    overridesOnly: true,
    validate: (v) => (v === '' || /^agent_[A-Za-z0-9]{8,64}$/.test(v) ? null : 'Az azonosító agent_ kezdetű, utána betűk és számok.'),
  },
  {
    key: 'VOICE_LIVE_ELEVENLABS_MAIN_AGENT_ID',
    type: 'string',
    default: '',
    description: 'A fő ügynök hangmódjához tartozó ElevenLabs hang-ügynök azonosítója (agent_...): ezen van rajta a döntés-javaslat eszköz is. Üresen a fő ügynök is a közös hang-ügynököt kapja, döntés-javaslat nélkül. Az ügynökön engedélyezni kell a nyelv felülírását (platform_settings.overrides.conversation_config_override.agent.language), mert az app ezzel küldi a hívás nyelvét; enélkül az ElevenLabs a hívást azonnal lezárja.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    ownerGated: true,
    overridesOnly: true,
    validate: (v) => (v === '' || /^agent_[A-Za-z0-9]{8,64}$/.test(v) ? null : 'Az azonosító agent_ kezdetű, utána betűk és számok.'),
  },
  {
    // GVOICEELCHOICE1211: the owner's chosen ElevenLabs voice, written by the app's settings save. mxd's ElevenLabs
    // voice shape (listen_id_ok: a letter or a digit first).
    key: 'VOICE_LIVE_ELEVENLABS_VOICE',
    type: 'string',
    default: '',
    description: 'Az élő hangmód ElevenLabs-hangjának azonosítója (voice_id), mindkét ElevenLabs hang-ügynökre. Az appból választható, ha az ügynökökön engedélyezve van a hang felülírása (platform_settings.overrides.conversation_config_override.tts.voice_id). Üresen, vagy ha a hang már nincs a fiók listáján, az ügynök saját hangja szól.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    ownerGated: true,
    overridesOnly: true,
    validate: (v) => (v === '' || /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(v) ? null : 'Hang-azonosító kell (betű vagy szám az elején, utána betű, szám, kötőjel, aláhúzás, legfeljebb 32 karakter).'),
  },
  {
    key: 'VOICE_LIVE_ELEVENLABS_VAULT_ID',
    type: 'string',
    default: '',
    description: 'Melyik vault-bejegyzés az ElevenLabs-kulcs az élő hangmódhoz (a bejegyzés azonosítója, nem a kulcs). Üresen az ElevenLabs nem választható.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    ownerGated: true,
    overridesOnly: true,
    validate: (v) => (v === '' || /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(v) ? null : 'A vault-bejegyzés azonosítója kell (betű, szám, pont, kötőjel, aláhúzás).'),
  },
  {
    key: 'VOICE_LIVE_OPENAI_VAULT_ID',
    type: 'string',
    default: '',
    description: 'Melyik vault-bejegyzés az OpenAI-kulcs az élő hangmódhoz (a bejegyzés azonosítója, nem a kulcs). Üresen az OpenAI nem választható. A hívás beállítását (modell, utasítás, eszközök, hang) a telepítés adja, nem az app.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    ownerGated: true,
    overridesOnly: true,
    validate: (v) => (v === '' || /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(v) ? null : 'A vault-bejegyzés azonosítója kell (betű, szám, pont, kötőjel, aláhúzás).'),
  },
  {
    key: 'VOICE_LIVE_OPENAI_MODEL',
    type: 'string',
    default: '',
    description: 'Az OpenAI élő hangmodell neve, ahogy a szolgáltató modell-listája írja (kisbetű, szám, pont, kötőjel). Üresen az OpenAI nem választható.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    ownerGated: true,
    overridesOnly: true,
    validate: (v) => (v === '' || /^[a-z0-9][a-z0-9._-]{0,63}$/.test(v) ? null : 'Modellnév kell (kisbetű, szám, pont, kötőjel, aláhúzás).'),
  },
  {
    key: 'VOICE_LIVE_OPENAI_VOICE',
    type: 'string',
    default: '',
    description: 'Az OpenAI élő hang beépített hangjának neve. Üresen az OpenAI nem választható.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    ownerGated: true,
    overridesOnly: true,
    validate: (v) => (v === '' || /^[a-z][a-z0-9_-]{0,31}$/.test(v) ? null : 'Hangnév kell (kisbetű, szám, kötőjel, aláhúzás).'),
  },
  {
    // GROMZOVOICEPROVIDER1207 5a (D1, Samu 38880; Dani 38891): the voices the owner may choose from the app.
    // OPENAIVOICEDEFAULT1210 (owner request, 2026-12-10, Marveen 93999): the earlier "no voice name in the code" rule
    // no longer holds for this list. While this setting is empty, the documented Realtime voices
    // (OPENAI_DEFAULT_VOICES in src/web/voice-token.ts) are offered; a non-empty value replaces them.
    key: 'VOICE_LIVE_OPENAI_VOICES',
    type: 'string',
    default: '',
    description: 'Az OpenAI élő hang további választható hangjai az appban, vesszővel elválasztva (legfeljebb 50, a beállított hang mindig választható). Üresen az OpenAI dokumentált Realtime-hangjai választhatók (alloy, ash, ballad, coral, echo, sage, shimmer, verse, marin, cedar); ha kitöltöd, ez a lista lép a helyükre.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    ownerGated: true,
    overridesOnly: true,
    validate: (v) => voiceListError(v, /^[a-z][a-z0-9_-]{0,31}$/),
  },
  {
    key: 'VOICE_LIVE_OPENAI_TRANSCRIBE_MODEL',
    type: 'string',
    default: '',
    description: 'Az OpenAI élő hang átírómodellje a gazda szavaihoz. Üresen az OpenAI nem választható: az app a csapat válasza után csak a gazda átírt szavai után enged ki új feladatot.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    ownerGated: true,
    overridesOnly: true,
    validate: (v) => (v === '' || /^[a-z0-9][a-z0-9._-]{0,63}$/.test(v) ? null : 'Modellnév kell (kisbetű, szám, pont, kötőjel, aláhúzás).'),
  },
  {
    key: 'VOICE_LIVE_GEMINI_VAULT_ID',
    type: 'string',
    default: '',
    description: 'Melyik vault-bejegyzés a Gemini API-kulcs az élő hangmódhoz (a bejegyzés azonosítója, nem a kulcs). Üresen a Gemini Live nem választható. A hívás beállítását (modell, utasítás, eszközök, hang) a telepítés rögzíti a tokenben, nem az app.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    ownerGated: true,
    overridesOnly: true,
    validate: (v) => (v === '' || /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(v) ? null : 'A vault-bejegyzés azonosítója kell (betű, szám, pont, kötőjel, aláhúzás).'),
  },
  {
    key: 'VOICE_LIVE_GEMINI_MODEL',
    type: 'string',
    default: '',
    description: 'A Gemini Live hangmodell neve, ahogy a szolgáltató modell-listája írja, a models/ előtag nélkül (kisbetű, szám, pont, kötőjel). Üresen a Gemini Live nem választható.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    ownerGated: true,
    overridesOnly: true,
    validate: (v) => (v === '' || /^[a-z0-9][a-z0-9._-]{0,63}$/.test(v) ? null : 'Modellnév kell a models/ előtag nélkül (kisbetű, szám, pont, kötőjel, aláhúzás).'),
  },
  {
    key: 'VOICE_LIVE_GEMINI_VOICE',
    type: 'string',
    default: '',
    description: 'A Gemini Live beépített hangjának neve, ahogy a szolgáltató írja (betű, szám, kötőjel). Üresen a Gemini Live nem választható.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    ownerGated: true,
    overridesOnly: true,
    validate: (v) => (v === '' || /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(v) ? null : 'Hangnév kell (betű, szám, kötőjel, aláhúzás).'),
  },
  {
    // GROMZOVOICEPROVIDER1207 5a: as VOICE_LIVE_OPENAI_VOICES, for Gemini Live.
    key: 'VOICE_LIVE_GEMINI_VOICES',
    type: 'string',
    default: '',
    description: 'A Gemini Live további választható hangjai az appban, vesszővel elválasztva, ahogy a szolgáltató írja (legfeljebb 50, a beállított hang mindig választható). Üresen csak a beállított hang választható.',
    module: 'channels',
    secret: false,
    requiresRestart: false,
    ownerGated: true,
    overridesOnly: true,
    validate: (v) => voiceListError(v, /^[A-Za-z][A-Za-z0-9_-]{0,31}$/),
  },
]

/** A voice list setting's check (GROMZOVOICEPROVIDER1207 5a): comma-separated, every item of the provider's voice
 *  shape, at most 50, no duplicates. The same rule as parseVoiceList in web/voice-token.ts (pinned by a test). */
function voiceListError(v: string, shape: RegExp): string | null {
  const text = v.trim()
  if (text === '') return null
  const items = text.split(',').map((x) => x.trim())
  if (items.length > 50) return 'Legfeljebb 50 hang adható meg.'
  if (items.some((x) => !shape.test(x))) return 'Minden elem hangnév kell legyen (betű, szám, kötőjel, aláhúzás), vesszővel elválasztva.'
  if (new Set(items).size !== items.length) return 'Egy hang csak egyszer szerepelhet.'
  return null
}

export function getSettingDefinition(key: string): SettingDefinition | undefined {
  return SETTINGS_REGISTRY.find((s) => s.key === key)
}

export function listSettingModules(): string[] {
  return [...new Set(SETTINGS_REGISTRY.map((s) => s.module))]
}

export interface SettingValidationResult {
  ok: boolean
  error?: string
  /** Normalised value (e.g. parsed int) to persist when ok === true. */
  value?: string | number
}

// Pure validation against a single registry entry. No I/O, no DB -- callers
// (the /api/settings route, tests) decide what happens with the result.
export function validateSettingValue(def: SettingDefinition, raw: unknown): SettingValidationResult {
  if (def.valueSet && def.valueSet.length > 0) {
    const str = String(raw)
    if (!def.valueSet.includes(str)) {
      return { ok: false, error: `Érvénytelen érték. Megengedett: ${def.valueSet.join(', ')}` }
    }
    return { ok: true, value: str }
  }

  if (def.type === 'boolean') {
    // Normalise any of true/false, 1/0, "1"/"0", "true"/"false" to the
    // canonical "1"/"0" string so it round-trips through .env and the bash
    // launcher (which compares against "1") identically.
    const s = String(raw).trim().toLowerCase()
    if (raw === true || s === '1' || s === 'true') return { ok: true, value: '1' }
    if (raw === false || s === '0' || s === 'false' || s === '') return { ok: true, value: '0' }
    return { ok: false, error: 'Logikai érték szükséges (be/ki).' }
  }

  if (def.type === 'int') {
    const n = typeof raw === 'number' ? raw : parseInt(String(raw), 10)
    if (!Number.isInteger(n)) return { ok: false, error: 'Egész szám szükséges.' }
    if (def.min !== undefined && n < def.min) return { ok: false, error: `Az érték legalább ${def.min} lehet.` }
    if (def.max !== undefined && n > def.max) return { ok: false, error: `Az érték legfeljebb ${def.max} lehet.` }
    return { ok: true, value: n }
  }

  if (def.type === 'color') {
    const str = String(raw)
    if (!HEX_COLOR_RE.test(str)) return { ok: false, error: 'Érvénytelen szín (várható formátum: #rrggbb).' }
    return { ok: true, value: str }
  }

  // 'string'
  if (def.validate) {
    const err = def.validate(String(raw))
    if (err) return { ok: false, error: err }
  }
  return { ok: true, value: String(raw) }
}
