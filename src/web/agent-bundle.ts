import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  cpSync,
  lstatSync,
  readdirSync,
  statSync,
} from 'node:fs'
import { exportBoundaryConfig, importBoundary, importedRecord, readEngineBoundaryStore, writeEngineBoundaryRecord, type BoundaryRecord, type PendingField } from './agent-engine-boundary.js'
import { removeCodexLaunchFile } from './agent-engine.js'
import { join, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { agentDir } from './agent-config.js'
import { MAIN_AGENT_ID, RESERVED_AGENT_IDS } from '../config.js'
import { sanitizeAgentName } from './sanitize.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { PACKAGE_AGENT_EXPORT_REFUSAL, isPackageAgentDir } from './agent-package/marker.js'
import {
  FS_IO, importTargetMemoryDir, liveFleetFileMemory, readMemoryFiles, targetIsShared, writeImportedMemory, type FileMemory,
} from './agent-file-memory.js'

// Portable per-agent export/import bundle.
//
// An "agent" on disk is the directory `agents/<name>/`. This module packs that
// directory into a single self-describing `.tar.gz` so one (or a few) chosen
// agents can be moved to another machine WITHOUT dragging the whole fleet or
// the global SQLite DB (that is what scripts/backup.sh is for). The bundle is
// the unit a user downloads from the dashboard on machine A and uploads on
// machine B.
//
// Two trust levels, selected at export time:
//   - secrets EXCLUDED (default): identity + behaviour only, safe to share.
//   - secrets INCLUDED: also the channel bot tokens (.env) + pairing state, for
//     a confidential move between the operator's own machines.
//
// We shell out to the system `tar` (same choice as scripts/backup.sh) rather
// than add a tar dependency: it is present on every macOS/Linux host the fleet
// runs on, and a staging dir keeps the archive layout identical across bsdtar
// and GNU tar (see the staging note in backup.sh).

export const BUNDLE_SCHEMA_VERSION = 1

export interface BundleManifest {
  schemaVersion: number
  // The sanitized agent name the bundle was exported as. Import re-sanitizes
  // and may override this (rename-on-import), but the original is recorded so
  // the operator can see where it came from.
  agentName: string
  // Whether channel tokens / pairing state were included.
  includesSecrets: boolean
  // Free-form provenance, never trusted for any logic.
  exportedBy?: string
  exportedAt?: string
  /**
   * ISSUE3056 (#3056): Claude Code's file memory. 'included' = file-memory/ is in the archive; 'shared' = the agent
   * writes to a folder the main agent or another agent shares, so it travels with the fleet export, never in one
   * agent's bundle; 'over_cap' = too large, left out; 'none' = the agent has none; 'not_requested' = an export
   * without secrets (Samu's decision on Dani N2: the memory carries free text about the owner, and a bundle without
   * secrets is the one the owner treats as shareable). Absent in older bundles.
   */
  fileMemory?: 'included' | 'shared' | 'over_cap' | 'none' | 'not_requested'
}

// Files/dirs that make up a portable agent, RELATIVE to agents/<name>/.
// Identity + behaviour, no machine-specific runtime state. These are copied
// regardless of the secrets flag.
const PORTABLE_ENTRIES = [
  'agent-config.json',
  'CLAUDE.md',
  'SOUL.md',
  '.mcp.json',
  'avatar.png',
  'avatar.jpg',
  'avatar.jpeg',
  'avatar.webp',
  '.claude/settings.json',
  '.claude/skills',
  '.claude/hooks',
  'memory',
] as const

// Channel secret files, relative to agents/<name>/. Only copied when the
// operator explicitly opts into a secrets-bearing export. The provider subdir
// (telegram/slack/discord) is discovered at pack time.
const CHANNEL_STATE_ROOT = join('.claude', 'channels')
const CHANNEL_SECRET_FILES = ['.env', 'access.json', 'invites.json'] as const
const CHANNEL_SECRET_DIRS = ['approved'] as const

// agent-config.json keys that are machine-specific and must NOT survive a move
// to another host: a remote agent's ssh host/workdir, a per-agent
// CLAUDE_CONFIG_DIR and a per-agent setup-token file (oauthTokenFile, 2fb86ef2)
// point at paths/credentials that only exist on the source machine. The approved
// external imports (EXTIMPORT1211) name files on the source machine, and only
// this machine's owner can approve files here. Stripped on import so an imported
// agent starts as a clean local agent the operator can re-point if needed.
const MACHINE_SPECIFIC_CONFIG_KEYS = ['remoteHost', 'remoteWorkdir', 'claudeConfigDir', 'codexConfigDir', 'oauthTokenFile', 'approvedExternalImports'] as const

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

// Recursively copy a relative entry from <srcRoot> into <dstRoot>, preserving
// its relative path. No-op when the source does not exist (a fresh agent may
// lack SOUL.md, an avatar, skills, etc. -- absence is normal, not an error).
function copyEntryInto(srcRoot: string, dstRoot: string, rel: string): void {
  const src = join(srcRoot, rel)
  if (!existsSync(src)) return
  const dst = join(dstRoot, rel)
  mkdirSync(join(dst, '..'), { recursive: true })
  cpSync(src, dst, { recursive: true })
}

// Stage the portable subset of an agent's source dir into <stageAgentDir>,
// optionally including channel secrets. Returns the list of relative entries
// actually staged. Pure-ish: reads <srcRoot>, writes only the staging dir, and
// never touches AGENTS_BASE_DIR -- so it is hermetically testable against an
// arbitrary source tree. The agentDir() resolution lives in the thin wrappers.
export function stageAgentDirForExport(
  srcRoot: string,
  stageAgentDir: string,
  includeSecrets: boolean,
): string[] {
  if (!existsSync(srcRoot)) throw new Error(`Agent source not found: ${srcRoot}`)
  // MIOAGENTINSTALL1114 (plan 4.2, N4): a package agent does not travel in a bundle (its PACKAGE.md is not a
  // portable entry, and carrying it would skip the package's entitlement check).
  if (isPackageAgentDir(srcRoot)) throw new PackageAgentExportError()
  mkdirSync(stageAgentDir, { recursive: true })

  const staged: string[] = []
  for (const rel of PORTABLE_ENTRIES) {
    if (existsSync(join(srcRoot, rel))) {
      copyEntryInto(srcRoot, stageAgentDir, rel)
      staged.push(rel)
    }
  }

  if (includeSecrets) {
    const channelsRoot = join(srcRoot, CHANNEL_STATE_ROOT)
    if (existsSync(channelsRoot)) {
      for (const provider of readdirSync(channelsRoot)) {
        const providerDir = join(channelsRoot, provider)
        try { if (!statSync(providerDir).isDirectory()) continue } catch { continue }
        for (const f of CHANNEL_SECRET_FILES) {
          const rel = join(CHANNEL_STATE_ROOT, provider, f)
          if (existsSync(join(srcRoot, rel))) { copyEntryInto(srcRoot, stageAgentDir, rel); staged.push(rel) }
        }
        for (const d of CHANNEL_SECRET_DIRS) {
          const rel = join(CHANNEL_STATE_ROOT, provider, d)
          if (existsSync(join(srcRoot, rel))) { copyEntryInto(srcRoot, stageAgentDir, rel); staged.push(rel) }
        }
      }
    }
  }

  return staged
}

/** Thrown by the export of a package agent; its message tells the owner what to do instead. */
export class PackageAgentExportError extends Error {
  constructor() {
    super(PACKAGE_AGENT_EXPORT_REFUSAL)
    this.name = 'PackageAgentExportError'
  }
}

// Thin wrapper: resolve the named agent's dir under AGENTS_BASE_DIR, then stage.
export function stageAgentForExport(
  name: string,
  stageAgentDir: string,
  includeSecrets: boolean,
): string[] {
  const staged = stageAgentDirForExport(agentDir(name), stageAgentDir, includeSecrets)
  // CODEXCONFHATAR1212 (C5): the bundle carries the store's boundary record, never the agent's own file values.
  const cfgPath = join(stageAgentDir, 'agent-config.json')
  if (existsSync(cfgPath)) {
    let cfg: unknown = {}
    try { cfg = JSON.parse(readFileSync(cfgPath, 'utf-8')) } catch { /* malformed: exported without boundary keys */ }
    const store = readEngineBoundaryStore()
    if (!store.ok) throw new Error('engine boundary store is unreadable; not exporting the agent boundary from its own file')
    const record = Object.hasOwn(store.agents, name) ? store.agents[name] : undefined
    const fileConfig = cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg as Record<string, unknown> : {}
    atomicWriteFileSync(cfgPath, JSON.stringify(exportBoundaryConfig(fileConfig, record), null, 2))
  }
  return staged
}

// CODEXCONFHATAR1212: an imported agent's boundary keys leave the staged file and become its store record (written
// once the agent dir is in place). A package is no owner decision: full-access and an unvalidated engine stay pending.
function splitStagedBoundary(stagedAgentDir: string): BoundaryRecord | null {
  const cfgPath = join(stagedAgentDir, 'agent-config.json')
  if (!existsSync(cfgPath)) return null
  let cfg: unknown
  try { cfg = JSON.parse(readFileSync(cfgPath, 'utf-8')) } catch { return null }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return null
  const split = importBoundary(cfg as Record<string, unknown>)
  atomicWriteFileSync(cfgPath, JSON.stringify(split.fileConfig, null, 2))
  return split.record
}

/**
 * ISSUE3056: stages the agent's file memory as <stage>/file-memory/ (slug-neutral) ONLY when it is the agent's own.
 * A shared folder is never staged: it holds the main agent's and the other agents' memory.
 */
export function stageFileMemoryForExport(fm: FileMemory | undefined, stage: string): NonNullable<BundleManifest['fileMemory']> {
  if (fm === undefined || fm.dir === null) return 'none'
  if (fm.shared) return 'shared'
  const r = readMemoryFiles(fm.dir)
  if (!r.ok) return 'over_cap'
  const out = join(stage, 'file-memory')
  mkdirSync(out, { recursive: true })
  for (const f of r.files) writeFileSync(join(out, f.name), f.bytes)
  return 'included'
}

/** #3086 N2 (Samu): the file memory follows includeSecrets, no switch of its own; without secrets it is not looked up. */
export function fileMemoryForExport(includeSecrets: boolean, lookup: () => FileMemory | undefined, stage: string): NonNullable<BundleManifest['fileMemory']> {
  return includeSecrets ? stageFileMemoryForExport(lookup(), stage) : 'not_requested'
}

// Build a .tar.gz bundle of agent <name> at <outPath>. Returns the manifest
// that was embedded. The archive layout is:
//   manifest.json
//   agent/<portable files...>
export function exportAgentBundle(
  name: string,
  outPath: string,
  opts: { includeSecrets?: boolean; exportedBy?: string; exportedAt?: string; fileMemoryOf?: (name: string) => FileMemory | undefined } = {},
): BundleManifest {
  const includeSecrets = opts.includeSecrets === true
  const stage = makeTempDir('marveen-agent-export-')
  try {
    const stageAgentDir = join(stage, 'agent')
    stageAgentForExport(name, stageAgentDir, includeSecrets)
    const fileMemory = fileMemoryForExport(includeSecrets, () => (opts.fileMemoryOf ?? ((n: string) => liveFleetFileMemory().get(n)))(name), stage)

    const manifest: BundleManifest = {
      schemaVersion: BUNDLE_SCHEMA_VERSION,
      agentName: name,
      includesSecrets: includeSecrets,
      fileMemory,
      ...(opts.exportedBy ? { exportedBy: opts.exportedBy } : {}),
      ...(opts.exportedAt ? { exportedAt: opts.exportedAt } : {}),
    }
    writeFileSync(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2))

    // Single plain tar over the staging dir -- identical output on bsdtar and
    // GNU tar (see backup.sh). `-C stage .` keeps names clean (no temp prefix).
    mkdirSync(join(outPath, '..'), { recursive: true })
    execFileSync('tar', ['-czf', outPath, '-C', stage, 'manifest.json', 'agent', ...(fileMemory === 'included' ? ['file-memory'] : [])])
    return manifest
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

// Parse + validate a bundle's manifest without unpacking the whole thing.
// Throws with an operator-facing message on anything malformed.
export function readBundleManifest(extractedRoot: string): BundleManifest {
  const manifestPath = join(extractedRoot, 'manifest.json')
  if (!existsSync(manifestPath)) {
    throw new Error('Invalid bundle: manifest.json missing (not a Marveen agent bundle?)')
  }
  let parsed: unknown
  try { parsed = JSON.parse(readFileSync(manifestPath, 'utf-8')) } catch {
    throw new Error('Invalid bundle: manifest.json is not valid JSON')
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('Invalid bundle: manifest.json malformed')
  const m = parsed as Record<string, unknown>
  const schemaVersion = typeof m.schemaVersion === 'number' ? m.schemaVersion : 0
  if (schemaVersion > BUNDLE_SCHEMA_VERSION) {
    throw new Error(
      `Bundle schema version ${schemaVersion} is newer than this install supports ` +
      `(max ${BUNDLE_SCHEMA_VERSION}). Update Marveen on this machine first.`,
    )
  }
  const agentName = typeof m.agentName === 'string' ? m.agentName : ''
  if (!agentName) throw new Error('Invalid bundle: manifest.json has no agentName')
  return {
    schemaVersion,
    agentName,
    includesSecrets: m.includesSecrets === true,
    ...(typeof m.exportedBy === 'string' ? { exportedBy: m.exportedBy } : {}),
    ...(typeof m.exportedAt === 'string' ? { exportedAt: m.exportedAt } : {}),
  }
}

// Strip machine-specific fields from a staged agent-config.json in place, so an
// imported agent never inherits the source host's ssh/remote/config-dir paths.
export function sanitizeImportedConfig(stagedAgentDir: string): void {
  const cfgPath = join(stagedAgentDir, 'agent-config.json')
  if (!existsSync(cfgPath)) return
  let cfg: Record<string, unknown>
  try { cfg = JSON.parse(readFileSync(cfgPath, 'utf-8')) } catch { return }
  let changed = false
  for (const key of MACHINE_SPECIFIC_CONFIG_KEYS) {
    if (key in cfg) { delete cfg[key]; changed = true }
  }
  if (changed) atomicWriteFileSync(cfgPath, JSON.stringify(cfg, null, 2))
}

export interface ImportResult {
  name: string
  manifest: BundleManifest
  overwritten: boolean
  /** CODEXCONFHATAR1212: the engine boundary fields that wait for the owner (absent when none). */
  boundaryPending?: PendingField[]
  /** ISSUE3056: what happened to the bundle's file-memory/ (absent when the bundle had none). */
  fileMemory?: { state: 'imported' | 'skipped_shared_target' | 'over_cap'; written: number; renamed: number; indexAppended: boolean }
}

// Import an agent bundle (a .tar.gz buffer or file) into agents/<name>/.
//   - overrideName: install under this name instead of the manifest's
//     (rename-on-import / collision resolution). Re-sanitized.
//   - overwrite: replace an existing agent dir of the same name; without it a
//     name collision throws so the caller can surface a 409.
//   - resolveDest: maps a sanitized name to its install path. Defaults to
//     agentDir() (the real AGENTS_BASE_DIR); overridden in tests to install
//     into a temp tree. safeJoin in agentDir() rejects traversal.
// Returns the final installed name + the bundle manifest.
export function importAgentBundle(
  bundle: Buffer,
  opts: {
    overrideName?: string; overwrite?: boolean; resolveDest?: (name: string) => string
    /** CODEXCONFHATAR1212: the engine boundary store to write (the live store by default; tests use their own). */
    boundaryPath?: string
    /** ISSUE3056: the imported agent's memory folder and whether it is shared (the live install's by default). */
    memoryTarget?: (name: string, dest: string) => { dir: string; shared: boolean }
    now?: () => Date
  } = {},
): ImportResult {
  const resolveDest = opts.resolveDest ?? agentDir
  const work = makeTempDir('marveen-agent-import-')
  try {
    const bundlePath = join(work, 'bundle.tar.gz')
    writeFileSync(bundlePath, bundle)
    const extractRoot = join(work, 'extracted')
    mkdirSync(extractRoot, { recursive: true })
    // Extract into an isolated dir. tar's own path-traversal guard plus our
    // staged layout (manifest.json + agent/) mean nothing escapes extractRoot.
    try {
      execFileSync('tar', ['-xzf', bundlePath, '-C', extractRoot])
    } catch {
      throw new Error('Invalid bundle: could not extract (not a gzip tar archive?)')
    }

    const manifest = readBundleManifest(extractRoot)
    const stagedAgentDir = join(extractRoot, 'agent')
    if (!existsSync(stagedAgentDir) || !statSync(stagedAgentDir).isDirectory()) {
      throw new Error('Invalid bundle: agent/ directory missing')
    }

    const rawName = (opts.overrideName ?? manifest.agentName).trim()
    const name = sanitizeAgentName(rawName)
    if (!name) throw new Error('Invalid agent name (empty after sanitization)')
    // Same reservation as POST /api/agents: the main agent is not under agents/.
    if (name === MAIN_AGENT_ID) throw new Error(`Agent name "${name}" is reserved for the main agent`)
    if (RESERVED_AGENT_IDS.includes(name)) throw new Error(`Agent name "${name}" is reserved by the system`)

    sanitizeImportedConfig(stagedAgentDir)
    // MIOAGENTINSTALL1114 (plan 4.2, M27): a package record from an archive must not make an agent a "package agent".
    dropPackageRecord(stagedAgentDir)
    const staged = splitStagedBoundary(stagedAgentDir)

    const dest = resolveDest(name) // agentDir: safeJoin rejects traversal
    const exists = existsSync(dest)
    if (exists && !opts.overwrite) {
      throw new Error(`Agent "${name}" already exists on this machine`)
    }
    // Before the old folder goes: a Codex trace may be in it.
    const boundary = importedRecord(name, dest, staged, opts.boundaryPath)
    if (exists) rmSync(dest, { recursive: true, force: true })
    mkdirSync(join(dest, '..'), { recursive: true })
    cpSync(stagedAgentDir, dest, { recursive: true })
    // Null removes an overwritten agent's old record too.
    writeEngineBoundaryRecord(name, boundary, opts.boundaryPath)
    // After the record: until then the launch file is what makes the agent wait for the owner.
    removeCodexLaunchFile(name)

    // ISSUE3056: the file memory, read as untrusted (lstat, plain *.md only, the cap), into the target's own folder,
    // never over an existing file, and never into a folder the main agent or another agent shares.
    let fileMemory: ImportResult['fileMemory']
    const memSrc = join(extractRoot, 'file-memory')
    if (existsSync(memSrc) && lstatSync(memSrc).isDirectory()) {
      const target = (opts.memoryTarget ?? ((n: string, d: string) => {
        const dir = importTargetMemoryDir(n, d)
        return { dir, shared: targetIsShared(dir, n, liveFleetFileMemory()) }
      }))(name, dest)
      const files = readMemoryFiles(memSrc)
      if (target.shared) fileMemory = { state: 'skipped_shared_target', written: 0, renamed: 0, indexAppended: false }
      else if (!files.ok) fileMemory = { state: 'over_cap', written: 0, renamed: 0, indexAppended: false }
      else {
        // Dani N1: the heading names the SANITIZED agent, never the archive's raw text.
        const w = writeImportedMemory(target.dir, files.files, name, (opts.now ?? (() => new Date()))(), FS_IO)
        fileMemory = { state: 'imported', written: w.written.length, renamed: w.renamed.length, indexAppended: w.indexAppended }
      }
    }

    return { name, manifest, overwritten: exists, ...(fileMemory ? { fileMemory } : {}), ...(boundary?.pending?.length ? { boundaryPending: boundary.pending } : {}) }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

/** The import copies everything but the package record folder (`.package/`, plan 4.2). */
function dropPackageRecord(stagedAgentDir: string): void {
  rmSync(join(stagedAgentDir, '.package'), { recursive: true, force: true })
}

// Suggested download filename for a bundle. basename() defends against any odd
// characters in the name (it is already sanitized upstream, but the filename
// goes into a Content-Disposition header).
export function bundleFilename(name: string): string {
  const safe = basename(name).replace(/[^A-Za-z0-9_-]/g, '') || 'agent'
  return `marveen-agent-${safe}.tar.gz`
}

// ===========================================================================
// Fleet bundle: ALL sub-agents in one archive.
//
// The same portability rules as a single-agent bundle, but for every agent
// under AGENTS_BASE_DIR at once (the main agent lives at PROJECT_ROOT and is
// NOT part of this -- use scripts/backup.sh for a whole-host move). Layout:
//   manifest.json        (kind: 'fleet', agents: [names...])
//   agents/<name>/<portable files...>
// The `kind: 'fleet'` discriminator + the plural `agents/` dir distinguish a
// fleet bundle from a single-agent one (manifest.json + agent/).
// ===========================================================================

export interface FleetBundleManifest {
  schemaVersion: number
  kind: 'fleet'
  // The sanitized agent names actually staged into the bundle.
  agents: string[]
  // MIOAGENTINSTALL1114 (plan 4.2): package agents left out (reinstall them from the catalog instead).
  skippedPackageAgents?: string[]
  includesSecrets: boolean
  exportedBy?: string
  exportedAt?: string
}

// Build a .tar.gz bundle of every named agent at <outPath>. Names that resolve
// to no source dir are silently skipped (a stale registry entry should not fail
// the whole export). Returns the embedded manifest.
export function exportAllAgentsBundle(
  outPath: string,
  names: string[],
  opts: { includeSecrets?: boolean; exportedBy?: string; exportedAt?: string } = {},
): FleetBundleManifest {
  const includeSecrets = opts.includeSecrets === true
  const stage = makeTempDir('marveen-fleet-export-')
  try {
    const agentsRoot = join(stage, 'agents')
    mkdirSync(agentsRoot, { recursive: true })

    const staged: string[] = []
    const skippedPackageAgents: string[] = []
    for (const name of names) {
      const safe = sanitizeAgentName(name)
      if (!safe || !existsSync(agentDir(name))) continue
      if (isPackageAgentDir(agentDir(name))) { skippedPackageAgents.push(safe); continue }
      stageAgentForExport(name, join(agentsRoot, safe), includeSecrets)
      staged.push(safe)
    }
    if (staged.length === 0) throw new Error('No exportable agents found')

    const manifest: FleetBundleManifest = {
      schemaVersion: BUNDLE_SCHEMA_VERSION,
      kind: 'fleet',
      agents: staged,
      ...(skippedPackageAgents.length > 0 ? { skippedPackageAgents } : {}),
      includesSecrets: includeSecrets,
      ...(opts.exportedBy ? { exportedBy: opts.exportedBy } : {}),
      ...(opts.exportedAt ? { exportedAt: opts.exportedAt } : {}),
    }
    writeFileSync(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2))

    mkdirSync(join(outPath, '..'), { recursive: true })
    execFileSync('tar', ['-czf', outPath, '-C', stage, 'manifest.json', 'agents'])
    return manifest
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

// Validate + parse a fleet manifest. Throws with an operator-facing message.
export function readFleetManifest(extractedRoot: string): FleetBundleManifest {
  const manifestPath = join(extractedRoot, 'manifest.json')
  if (!existsSync(manifestPath)) {
    throw new Error('Invalid bundle: manifest.json missing (not a Marveen bundle?)')
  }
  let parsed: unknown
  try { parsed = JSON.parse(readFileSync(manifestPath, 'utf-8')) } catch {
    throw new Error('Invalid bundle: manifest.json is not valid JSON')
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('Invalid bundle: manifest.json malformed')
  const m = parsed as Record<string, unknown>
  const schemaVersion = typeof m.schemaVersion === 'number' ? m.schemaVersion : 0
  if (schemaVersion > BUNDLE_SCHEMA_VERSION) {
    throw new Error(
      `Bundle schema version ${schemaVersion} is newer than this install supports ` +
      `(max ${BUNDLE_SCHEMA_VERSION}). Update Marveen on this machine first.`,
    )
  }
  if (m.kind !== 'fleet') throw new Error('Invalid bundle: not a fleet bundle')
  const agents = Array.isArray(m.agents) ? m.agents.filter((a): a is string => typeof a === 'string') : []
  return {
    schemaVersion,
    kind: 'fleet',
    agents,
    includesSecrets: m.includesSecrets === true,
    ...(typeof m.exportedBy === 'string' ? { exportedBy: m.exportedBy } : {}),
    ...(typeof m.exportedAt === 'string' ? { exportedAt: m.exportedAt } : {}),
  }
}

// Cheaply read just manifest.json out of a bundle to tell a single-agent bundle
// (kind absent/'agent') from a fleet bundle (kind 'fleet'). Lets one import
// endpoint accept either format. Throws on a non-extractable / manifest-less
// archive (same operator-facing wording as the full importers).
export function peekBundleKind(bundle: Buffer): 'agent' | 'fleet' {
  const work = makeTempDir('marveen-bundle-peek-')
  try {
    const bundlePath = join(work, 'bundle.tar.gz')
    writeFileSync(bundlePath, bundle)
    try {
      execFileSync('tar', ['-xzf', bundlePath, '-C', work, 'manifest.json'])
    } catch {
      throw new Error('Invalid bundle: could not extract (not a gzip tar archive?)')
    }
    const manifestPath = join(work, 'manifest.json')
    if (!existsSync(manifestPath)) {
      throw new Error('Invalid bundle: manifest.json missing (not a Marveen bundle?)')
    }
    let parsed: unknown
    try { parsed = JSON.parse(readFileSync(manifestPath, 'utf-8')) } catch {
      throw new Error('Invalid bundle: manifest.json is not valid JSON')
    }
    return parsed && typeof parsed === 'object' && (parsed as Record<string, unknown>).kind === 'fleet'
      ? 'fleet'
      : 'agent'
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

export interface FleetImportResult {
  imported: { name: string; overwritten: boolean; boundaryPending?: PendingField[] }[]
  skipped: { name: string; reason: string }[]
  includesSecrets: boolean
}

// Import every agent from a fleet bundle. Per-agent collisions are NOT fatal:
//   - overwrite=false -> existing agents are skipped (reason 'already exists'),
//     fresh ones imported. The caller can re-POST with overwrite=1.
//   - overwrite=true  -> existing agents are replaced.
// A malformed bundle (bad archive / wrong kind) throws as a whole.
export function importAllAgentsBundle(
  bundle: Buffer,
  opts: { overwrite?: boolean; resolveDest?: (name: string) => string; boundaryPath?: string } = {},
): FleetImportResult {
  const resolveDest = opts.resolveDest ?? agentDir
  const work = makeTempDir('marveen-fleet-import-')
  try {
    const bundlePath = join(work, 'bundle.tar.gz')
    writeFileSync(bundlePath, bundle)
    const extractRoot = join(work, 'extracted')
    mkdirSync(extractRoot, { recursive: true })
    try {
      execFileSync('tar', ['-xzf', bundlePath, '-C', extractRoot])
    } catch {
      throw new Error('Invalid bundle: could not extract (not a gzip tar archive?)')
    }

    const manifest = readFleetManifest(extractRoot)
    const agentsRoot = join(extractRoot, 'agents')
    if (!existsSync(agentsRoot) || !statSync(agentsRoot).isDirectory()) {
      throw new Error('Invalid bundle: agents/ directory missing')
    }

    const imported: { name: string; overwritten: boolean; boundaryPending?: PendingField[] }[] = []
    const skipped: { name: string; reason: string }[] = []
    for (const entry of readdirSync(agentsRoot)) {
      const stagedAgentDir = join(agentsRoot, entry)
      try { if (!statSync(stagedAgentDir).isDirectory()) continue } catch { continue }
      const name = sanitizeAgentName(entry)
      if (!name) { skipped.push({ name: entry, reason: 'invalid name' }); continue }
      if (name === MAIN_AGENT_ID) { skipped.push({ name, reason: 'reserved for the main agent' }); continue }
      if (RESERVED_AGENT_IDS.includes(name)) { skipped.push({ name, reason: 'reserved by the system' }); continue }

      sanitizeImportedConfig(stagedAgentDir)
      dropPackageRecord(stagedAgentDir)
      const staged = splitStagedBoundary(stagedAgentDir)
      const dest = resolveDest(name) // agentDir: safeJoin rejects traversal
      const exists = existsSync(dest)
      if (exists && !opts.overwrite) { skipped.push({ name, reason: 'already exists' }); continue }
      const boundary = importedRecord(name, dest, staged, opts.boundaryPath) // before the old folder goes, as above
      if (exists) rmSync(dest, { recursive: true, force: true })
      mkdirSync(join(dest, '..'), { recursive: true })
      cpSync(stagedAgentDir, dest, { recursive: true })
      writeEngineBoundaryRecord(name, boundary, opts.boundaryPath)
      removeCodexLaunchFile(name)
      imported.push({ name, overwritten: exists, ...(boundary?.pending?.length ? { boundaryPending: boundary.pending } : {}) })
    }

    return { imported, skipped, includesSecrets: manifest.includesSecrets }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

export function fleetBundleFilename(): string {
  return 'marveen-fleet.tar.gz'
}
