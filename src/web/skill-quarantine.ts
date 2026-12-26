// Skill quarantine (MARVEENGAPS1020 (b)).
//
// A skill is an instruction set that every agent loading it follows, and the
// global root (~/.claude/skills) is loaded by EVERY agent of the fleet. Until
// this module, the two API routes that bring new skill content in went live
// on the spot: POST /api/skills wrote an LLM-generated SKILL.md straight into
// the global root, and POST /api/skills/import unzipped an uploaded archive
// there after structural checks only (path traversal, name clash, symlinks,
// a SKILL.md somewhere). The text, and any script shipped next to it, was never
// looked at. The per-agent twins (/api/agents/:name/skills and .../import) did
// the same into an agent's own root.
//
// Now all four write into a PENDING area outside every skill root:
// <store>/skills-pending/<id>/{meta.json, skill/}. Nothing there is loaded by
// Claude Code (store/ is not a skill root, and no agent's config points at it),
// so a pending skill is inert data. It becomes live only through
// approvePending(), which the dashboard calls after showing the approver the
// full file list and the scan report below, bound to the hash of exactly the
// content that was shown.
//
// What the scan is, and what it is not (Jumanji's SKILLSCAN824 research): no
// text classifier is a security boundary for prompt injection; the published
// evaluations defeat the best of them almost completely. The scan is a TRIAGE
// list for the human in front of the approve button, never an auto-verdict:
// it lists every file (script, binary, executable bit), invisible Unicode
// (zero-width and tag characters a reader cannot see but the model reads), and
// the injection shapes the browser-content hook already names
// (scripts/hooks/browser-content-notice.py), plus a few install/exec shapes
// that a skill has no business carrying. An empty list does not mean safe.
// The load-bearing control is that nothing goes live without that approval,
// while the switch is ON. SKILLAPPROVALOFF1101 (owner, 2026-11-01): the hold is
// a switch, SKILL_QUARANTINE, OFF by default (SKILLQUARANTINEDEF1109, owner,
// 2026-11-18, customer installs too). OFF, a queued skill goes live at
// once on the same path (goLiveUnquarantined below): scanned, bound to the
// scanned hash, one audit line in store/skills-audit.jsonl, and what the scan
// cannot show in full still waits, as does a finding of a strong shape
// (SKILL_HOLD_PATTERNS, SKILLHOLDSTRONG1117), and so does a findings list that
// reached its cap, since a strong finding past the cap is not in it. For every other finding, the scan
// and the audit are a record, not a gate.
//
// Not covered here (stated, not hidden):
//   - an agent writing a skill directory directly with its file tools. For its
//     OWN root (<its working dir>/.claude/skills, loaded by that agent only)
//     this is by design: it is the agent's notebook. For the global root the
//     shipped instructions route every new or improved skill through
//     POST /api/skills/propose (queueProposedSkill below), but the same OS user
//     can still write ~/.claude/skills, so that is an instruction, not a
//     boundary;
//   - the fleet import, the agent-bundle import and the `skill` CLI, which
//     have their own paths;
//   - an agent package install (POST /api/agents/install-package,
//     MIOAGENTINSTALL1114 N10): its skills go straight into the agent's own
//     .claude/skills/, in the owner's session; the scanner runs on them in
//     REPORTING mode only (an audit line with event package_install_scanned
//     and the counts in the install answer), the switch does not apply;
//   - editing a LIVE skill's SKILL.md through PUT /api/skills/:name;
//   - who approves: since kanban 2c72e07c the approve and reject routes take
//     the owner's session (mayActAsOwner, the #2163 predicate), not the
//     shared dashboard token every agent holds; not even before the first
//     dashboard login exists (OWNERGATE4-1104). That makes "only a human approves" hold as
//     far as the dashboard can tell a human apart; an agent able to hijack the
//     owner's browser session is outside it (per-agent identity, #1985).

import { createHash, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  appendFileSync, closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, relative, sep } from 'node:path'
import { MAIN_AGENT_ID, PROJECT_ROOT, STORE_DIR } from '../config.js'
import { logger } from '../logger.js'
import { getEffectiveSettingValue } from '../settings-store.js'
import { agentDir } from './agent-config.js'
import { atomicWriteFileSync } from './atomic-write.js'

// 'project' (SKILLPROPOSESCOPE1104): the install's own <root>/.claude/skills. Every agent works below the root, so it
// loads like the global one; a proposal of a name that lives there replaces it THERE (never a second, global copy).
export type SkillTarget = { scope: 'global' } | { scope: 'project' } | { scope: 'agent'; agent: string }
export type PendingSource = 'generate' | 'import' | 'propose'

export interface PendingMeta {
  id: string
  name: string
  target: SkillTarget
  source: PendingSource
  createdAt: string
  // 'propose' only: the live skill this proposal replaces, by the hash of its directory when proposed.
  replaces?: { hash: string }
  // 'propose' only: who sent it (the authenticated agent, when the request carried one) and why.
  proposedBy?: string
  reason?: string
  // 'propose' only (SKILLSPLIT1101): the references/*.md files the proposal brought, and whether each
  // overwrote a file of the live skill. Informational, for the approver; the hash binds the files themselves.
  proposedFiles?: Array<{ path: string; replaced: boolean }>
}

export interface ScanFile {
  path: string
  size: number
  kind: 'markdown' | 'script' | 'binary' | 'other'
  executable: boolean
  shebang?: string
  sha256: string
  // The FULL text of a non-binary file (#2088 review: the approver sees every
  // byte the hash binds). Absent for a binary file, which is shown by size
  // and sha256 only, and in the summary listing.
  text?: string
  // An image only: the readable runs between its bytes (#2088 delta 3). A
  // real PNG header with text behind it opens as a picture in the Read tool,
  // but `cat` hands that text to the model, so it is shown and scanned.
  strings?: string
}

export interface ScanFinding {
  file: string
  line: number
  pattern: string
  excerpt: string
}

export interface ScanReport {
  files: ScanFile[]
  findings: ScanFinding[]
  totalBytes: number
  // true when the bounds below stopped the scan: the approver is told the
  // list is incomplete instead of reading a short list as a clean one.
  truncated: boolean
  // true when the findings list hit its cap. Every file is still shown in
  // full, so this alone does not block the approval (#2088 review).
  findingsTruncated: boolean
  // Files the approver cannot read (a native executable, a PDF): their presence
  // makes the skill not approvable from the dashboard.
  unreviewable: string[]
}

export interface PendingSkill extends PendingMeta {
  hash: string
  report: ScanReport
  // false when the scan bounds stopped it: such a skill cannot be shown in
  // full, so it cannot be approved here.
  approvable: boolean
  liveSkillMd?: string
  // A proposal (SKILLSPLIT1101 follow-up, Dani 65296, Samu 65304): the files that are NOT the proposal's own
  // (SKILL.md, proposedFiles) but differ from the live skill's file, byte for byte, or have no live file. They were
  // meant to be copied from the live skill unchanged; the hash is computed when the skill is shown, so a change
  // made in the pending dir after the proposal is inside it, and the card must not call such a file unchanged.
  liveDrift?: Array<{ path: string; live: 'changed' | 'missing' }>
}

export const SKILL_PENDING_DIRNAME = 'skills-pending'
const MAX_FILES = 300
const MAX_BYTES = 8 * 1024 * 1024
const MAX_FINDINGS = 200

export function pendingRoot(): string {
  return join(STORE_DIR, SKILL_PENDING_DIRNAME)
}

export function globalSkillsRoot(): string {
  return join(homedir(), '.claude', 'skills')
}

// The live root a target resolves to. The main agent's own root IS the
// global one (agents-skills.ts skillsRootFor).
// The main agent's own root IS the global one, so a skill queued for it is
// queued as global, and the approver sees "global" (#2088 review: it showed as
// "Agent: <main>" and then went into the root the whole fleet loads).
export function normalizeTarget(target: SkillTarget): SkillTarget {
  return target.scope === 'agent' && target.agent === MAIN_AGENT_ID ? { scope: 'global' } : target
}

export function projectSkillsRoot(): string {
  return join(PROJECT_ROOT, '.claude', 'skills')
}

export function targetRoot(target: SkillTarget): string {
  if (target.scope === 'project') return projectSkillsRoot()
  if (target.scope === 'global' || target.agent === MAIN_AGENT_ID) return globalSkillsRoot()
  return join(agentDir(target.agent), '.claude', 'skills')
}

const ID_RE = /^[a-z0-9-]{1,80}--[0-9a-f]{12}$/
/** The pending id's shape (SKILLAPPROVEGZ1221: a skill_approve spec is checked against it). */
export const PENDING_ID_RE: RegExp = ID_RE

function newId(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'skill'
  return `${slug}--${randomBytes(6).toString('hex')}`
}

function entryDir(id: string): string {
  if (!ID_RE.test(id)) throw new Error('invalid pending id')
  return join(pendingRoot(), id)
}

function sameTarget(a: SkillTarget, b: SkillTarget): boolean {
  if (a.scope !== b.scope) return false
  if (a.scope === 'agent') return b.scope === 'agent' && a.agent === b.agent
  return true
}

function readMeta(id: string): PendingMeta | null {
  try {
    const meta = JSON.parse(readFileSync(join(entryDir(id), 'meta.json'), 'utf-8')) as PendingMeta
    return meta && meta.id === id ? meta : null
  } catch { return null }
}

function listIds(): string[] {
  try { return readdirSync(pendingRoot()).filter((f) => ID_RE.test(f)) } catch { return [] }
}

// Why a name cannot be queued for a target: a live skill of that name, or a
// pending one waiting for the same target. null = free.
export function nameConflict(target: SkillTarget, name: string): 'live' | 'pending' | null {
  target = normalizeTarget(target)
  if (existsSync(join(targetRoot(target), name))) return 'live'
  for (const id of listIds()) {
    const m = readMeta(id)
    if (m && m.name === name && sameTarget(m.target, target)) return 'pending'
  }
  return null
}

function writeMeta(dir: string, meta: PendingMeta): void {
  atomicWriteFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2))
}

// A generated skill: one SKILL.md.
export function queueGeneratedSkill(targetIn: SkillTarget, name: string, skillMd: string): PendingMeta {
  const target = normalizeTarget(targetIn)
  const id = newId(name)
  const dir = entryDir(id)
  mkdirSync(join(dir, 'skill'), { recursive: true })
  atomicWriteFileSync(join(dir, 'skill', 'SKILL.md'), skillMd)
  const meta: PendingMeta = { id, name, target, source: 'generate', createdAt: new Date().toISOString() }
  writeMeta(dir, meta)
  return meta
}

// An imported skill directory (already extracted and checked by the caller):
// moved, not copied, so nothing of it stays outside the pending area.
export function queueImportedSkillDir(targetIn: SkillTarget, name: string, srcDir: string): PendingMeta {
  const target = normalizeTarget(targetIn)
  const id = newId(name)
  const dir = entryDir(id)
  mkdirSync(dir, { recursive: true })
  renameSync(srcDir, join(dir, 'skill'))
  const meta: PendingMeta = { id, name, target, source: 'import', createdAt: new Date().toISOString() }
  writeMeta(dir, meta)
  return meta
}

export const SKILL_REPLACED_DIRNAME = 'skills-replaced'
export function replacedRoot(): string { return join(STORE_DIR, SKILL_REPLACED_DIRNAME) }
export const MAX_PROPOSED_SKILL_BYTES = 256 * 1024

// SKILLBAKEXCL1209: a backup left next to a live skill file (SKILL.md.bak, SKILL.md.bak-<stamp>, x.bak.1, x.backup,
// notes.md~) is not part of the skill. A replacement proposal copies the live skill in, so every such backup rode along:
// shown to the approver, bound by the hash, counted against the scan's bounds (enough of them make the proposal
// unapprovable), and reported as live drift whenever the live backup moved. They are left out of that copy only. The
// live skill keeps them until an approval, which moves the whole old directory, backups included, to the replaced area
// (none deleted). The live hash a replacement is bound to (replaces.hash) still covers the whole live directory: a live
// backup created or changed after the proposal makes the approval refuse (409) with nothing changed, like any other
// live change; propose again.
export function isSkillBackupName(name: string): boolean {
  return /\.(?:bak|backup)(?:$|[-._~0-9])/i.test(name) || name.endsWith('~')
}

// SKILLAPPROVALOFF1101 follow-up (Samu 65825): a pending proposal another proposal of the same name supersedes is
// moved here, never deleted: <store>/skills-superseded/<id>/{meta.json, skill/}.
export const SKILL_SUPERSEDED_DIRNAME = 'skills-superseded'
export function supersededRoot(): string { return join(STORE_DIR, SKILL_SUPERSEDED_DIRNAME) }

export type ProposeResult =
  // waiting: the id of the waiting proposal of this name the caller allowed this one to supersede (still in place).
  | { ok: true; meta: PendingMeta; waiting?: string }
  | { ok: false; status: number; error: string }

// SKILLSPLIT1101 (Samu 65105): a proposal may bring reference files next to its SKILL.md, so a long skill can be
// split (SKILL.md under 500 lines, the details in references/). ONLY flat references/<name>.md: no subdirectory,
// no "..", no absolute path, no backslash, no hidden name, markdown only, text only. They land in the pending
// directory like the SKILL.md, so the scan shows them in full and the approval hash binds them; on approval they
// overwrite or add to the live skill's references/, and every other live file stays (the pending dir is a copy).
// A proposal never deletes a file: it only adds or overwrites. (Backup files are not carried over, see isSkillBackupName:
// on approval they leave the live skill with the old version, into the replaced area.)
export const MAX_PROPOSED_FILES = 20
export const MAX_PROPOSED_FILE_BYTES = MAX_PROPOSED_SKILL_BYTES
export const MAX_PROPOSED_TOTAL_BYTES = 1024 * 1024
// A whitelist (Dani 65108): lowercase ASCII only, one level. Lowercase because the macOS filesystem does not tell
// References/X.md from references/x.md, so two keys could land on one file; ASCII so no NFC/NFD twin either.
const PROPOSED_FILE_RE = /^references\/[a-z0-9][a-z0-9._-]{0,99}\.md$/

export type ProposedFiles = Array<{ path: string; content: string }>
// A UTF-16 surrogate without its pair: not encodable as UTF-8 (String.prototype.isWellFormed is ES2024, past our lib).
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

// The `files` field of a proposal, checked: a JSON object of path -> text. Absent or null is no files.
export function parseProposedFiles(raw: unknown, skillMdBytes: number): { ok: true; files: ProposedFiles } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, files: [] }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'files must be an object of "references/<name>.md": text' }
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > MAX_PROPOSED_FILES) return { ok: false, error: `files: at most ${MAX_PROPOSED_FILES} files` }
  let total = skillMdBytes
  const files: ProposedFiles = []
  for (const [path, content] of entries) {
    if (!PROPOSED_FILE_RE.test(path) || path.includes('..')) {
      return { ok: false, error: `files: ${JSON.stringify(path.slice(0, 120))} is not allowed (only references/<name>.md, no subdirectory)` }
    }
    if (typeof content !== 'string') return { ok: false, error: `files: ${path} must be text` }
    // Text only: no NUL, and no lone surrogate (it would be written as U+FFFD, not as what was sent).
    if (content.includes('\0') || LONE_SURROGATE_RE.test(content)) return { ok: false, error: `files: ${path} is not plain UTF-8 text` }
    const bytes = Buffer.byteLength(content)
    if (bytes > MAX_PROPOSED_FILE_BYTES) return { ok: false, error: `files: ${path} is over ${MAX_PROPOSED_FILE_BYTES} bytes` }
    total += bytes
    if (total > MAX_PROPOSED_TOTAL_BYTES) return { ok: false, error: `skill_md and files together are over ${MAX_PROPOSED_TOTAL_BYTES} bytes` }
    files.push({ path, content })
  }
  return { ok: true, files }
}

// Where a proposal of `name` goes (SKILLPROPOSESCOPE1104, Marveen 68194): the project root when the name lives there
// (replaced in place, its scripts/ and references/ kept, the same hash binding), else the global root. A name that
// lives in BOTH is refused: a proposal must not pick one of two live copies, nor make a third state; removing the
// duplicate is the owner's or the main agent's decision.
export function proposeTarget(name: string): { ok: true; target: SkillTarget } | { ok: false; status: number; error: string } {
  const lives = (dir: string): boolean => { try { lstatSync(join(dir, name)); return true } catch { return false } }
  // One directory under two names (the project root symlinked to the global one): one root, not a duplicate.
  // Without this, every existing name would be "in both" and every proposal a 409 (Dani 68501).
  const real = (dir: string): string | null => { try { return realpathSync(dir) } catch { return null } }
  const pr = real(projectSkillsRoot())
  if (pr !== null && pr === real(globalSkillsRoot())) return { ok: true, target: { scope: 'global' } }
  const inProject = lives(projectSkillsRoot())
  const inGlobal = lives(globalSkillsRoot())
  if (inProject && inGlobal) {
    return { ok: false, status: 409, error: `A skill named ${name} lives both in the global root and in the project root (.claude/skills); a proposal cannot pick one. Removing the duplicate is the owner's or the main agent's decision.` }
  }
  return { ok: true, target: inProject ? { scope: 'project' } : { scope: 'global' } }
}

// A complete SKILL.md proposed by an agent for the global root, or for the project root when the name lives there
// (proposeTarget). Never written into a skill root here.
// `mayReplacePending` (SKILLAPPROVALOFF1101 follow-up, Samu 65825, Dani 65845): when a proposal of this name is
// already waiting and the caller lets this one supersede it, the new one is queued beside it and its id comes back as
// `waiting`; the caller archives it (archiveSuperseded) only after the new one went live. Without it, or when it says
// no, a waiting one of the same name is a 409.
export function queueProposedSkill(
  name: string,
  skillMd: string,
  opts: { proposedBy?: string; reason?: string; files?: ProposedFiles; mayReplacePending?: (waiting: PendingMeta) => boolean } = {},
): ProposeResult {
  const where = proposeTarget(name)
  if (!where.ok) return { ok: false, status: where.status, error: where.error }
  const target = where.target
  const files = opts.files ?? []
  // The same gate as the route, here too: this function is the one that writes.
  for (const f of files) {
    if (!PROPOSED_FILE_RE.test(f.path) || f.path.includes('..')) return { ok: false, status: 400, error: `files: ${f.path} is not allowed` }
  }
  let waiting: PendingMeta | null = null
  for (const pid of listIds()) {
    const m = readMeta(pid)
    if (m && m.name === name && sameTarget(m.target, target)) {
      if (waiting || !opts.mayReplacePending?.(m)) {
        return { ok: false, status: 409, error: 'A skill with this name is already waiting for approval' }
      }
      waiting = m
    }
  }
  const live = join(targetRoot(target), name)
  let replaces: { hash: string } | undefined
  let st: ReturnType<typeof lstatSync> | null
  try { st = lstatSync(live) } catch { st = null }
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory() || hasSymlink(live)) {
      return { ok: false, status: 400, error: 'The live skill is a symlink or contains one; it cannot be replaced through a proposal' }
    }
    replaces = { hash: skillDirHash(live) }
  }
  const id = newId(name)
  const dir = entryDir(id)
  mkdirSync(join(dir, 'skill'), { recursive: true })
  // A replacement keeps the live skill's other files (scripts/, references/, ...): they are copied
  // in, so the approver sees, and the hash binds, exactly the directory that goes live. Backup files are not
  // (isSkillBackupName): they are not part of the skill.
  if (replaces) {
    cpSync(live, join(dir, 'skill'), {
      recursive: true, verbatimSymlinks: true,
      filter: (src) => src === live || !isSkillBackupName(basename(src)),
    })
  }
  atomicWriteFileSync(join(dir, 'skill', 'SKILL.md'), skillMd)
  const proposedFiles: Array<{ path: string; replaced: boolean }> = []
  if (files.length) {
    const refDir = join(dir, 'skill', 'references')
    // The copied live skill had no symlink (checked above); still, write only into a real directory.
    let rst: ReturnType<typeof lstatSync> | null
    try { rst = lstatSync(refDir) } catch { rst = null }
    if (rst && (rst.isSymbolicLink() || !rst.isDirectory())) {
      rmSync(dir, { recursive: true, force: true })
      return { ok: false, status: 400, error: 'The live skill\'s references is not a directory; it cannot take proposed files' }
    }
    mkdirSync(refDir, { recursive: true })
    for (const f of files) {
      const abs = join(dir, 'skill', f.path)
      let fst: ReturnType<typeof lstatSync> | null
      try { fst = lstatSync(abs) } catch { fst = null }
      if (fst && !fst.isFile()) {
        rmSync(dir, { recursive: true, force: true })
        return { ok: false, status: 400, error: `files: ${f.path} exists in the live skill and is not a regular file` }
      }
      atomicWriteFileSync(abs, f.content)
      // Read back without following: what went in must be a regular file inside a real directory.
      let after: ReturnType<typeof lstatSync> | null
      try { after = lstatSync(abs) } catch { after = null }
      let dirAfter: ReturnType<typeof lstatSync> | null
      try { dirAfter = lstatSync(refDir) } catch { dirAfter = null }
      if (!after || !after.isFile() || !dirAfter || dirAfter.isSymbolicLink() || !dirAfter.isDirectory()) {
        rmSync(dir, { recursive: true, force: true })
        return { ok: false, status: 400, error: `files: ${f.path} could not be written as a regular file` }
      }
      proposedFiles.push({ path: f.path, replaced: !!fst })
    }
  }
  const meta: PendingMeta = {
    id, name, target, source: 'propose', createdAt: new Date().toISOString(),
    ...(replaces ? { replaces } : {}),
    ...(opts.proposedBy ? { proposedBy: opts.proposedBy } : {}),
    ...(opts.reason ? { reason: opts.reason } : {}),
    ...(proposedFiles.length ? { proposedFiles } : {}),
  }
  writeMeta(dir, meta)
  // The waiting one is NOT touched here: it moves aside only once the new one went live (archiveSuperseded), so a new
  // proposal the scan holds never makes the old one disappear (Dani 65845).
  return { ok: true, meta, ...(waiting ? { waiting: waiting.id } : {}) }
}

/** Moves a waiting proposal aside, whole, into the superseded area (never deleted, never loaded, never listed:
 *  it is outside the pending area, so neither an approval nor switching the quarantine back ON brings it back).
 *  Returns the hash it had, or null when it could not be moved (then it stays waiting). */
export function archiveSuperseded(id: string): { hash: string; proposedBy: string | null } | null {
  let meta: PendingMeta | null
  try { meta = readMeta(id) } catch { meta = null }
  if (!meta) return null
  const from = entryDir(id)
  const hash = skillDirHash(join(from, 'skill'), meta)
  try {
    mkdirSync(supersededRoot(), { recursive: true })
    renameSync(from, join(supersededRoot(), id))
  } catch {
    return null
  }
  return { hash, proposedBy: meta.proposedBy ?? null }
}

// A scratch directory for extracting an upload, inside the pending area (same
// filesystem, so the queue step is a rename) and never inside a skill root.
export function newExtractDir(): string {
  const dir = join(pendingRoot(), `_extract_${randomBytes(8).toString('hex')}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

// Every regular file under `root`, sorted, with its path relative to root.
function filesUnder(root: string): string[] {
  const out: string[] = []
  const rec = (dir: string) => {
    let names: string[]
    try { names = readdirSync(dir).sort() } catch { return }
    for (const n of names) {
      const abs = join(dir, n)
      let st
      try { st = lstatSync(abs) } catch { continue }
      if (st.isDirectory()) rec(abs)
      else out.push(relative(root, abs).split(sep).join('/'))
    }
  }
  rec(root)
  return out
}

function hasSymlink(root: string): boolean {
  const rec = (dir: string): boolean => {
    let names: string[]
    try { names = readdirSync(dir) } catch { return false }
    for (const n of names) {
      const abs = join(dir, n)
      let st
      try { st = lstatSync(abs) } catch { continue }
      if (st.isSymbolicLink()) return true
      if (st.isDirectory() && rec(abs)) return true
    }
    return false
  }
  return rec(root)
}

// The hash an approval is bound to: the name, target and source the approver
// was shown (meta.json, #2088 review), then every file's relative path and
// bytes, length-framed, in sorted order. A file added, removed or changed, or
// the target or name edited after the approver looked, changes it, and the
// approval no longer applies.
export function skillDirHash(root: string, meta?: Pick<PendingMeta, 'name' | 'target' | 'source' | 'replaces'>): string {
  const h = createHash('sha256')
  h.update('marveen-pending-skill-v2\n')
  const metaJson = JSON.stringify(meta ? { name: meta.name, target: meta.target, source: meta.source, ...(meta.replaces ? { replaces: meta.replaces } : {}) } : null)
  h.update(`meta\0${Buffer.byteLength(metaJson)}\0${metaJson}`)
  for (const rel of filesUnder(root)) {
    const buf = readRegularFile(join(root, rel))
    if (buf === null) { h.update(`${rel}\0special\0`); continue }
    h.update(`${rel}\0${buf.length}\0`)
    h.update(buf)
  }
  return h.digest('hex')
}

// Only a regular file is read, checked on the open descriptor; any other kind of entry is bound by its path
// alone (null). An entry that cannot be opened or read counts as empty, as before.
function readRegularFile(abs: string): Buffer | null {
  let fd: number
  try { fd = openSync(abs, constants.O_RDONLY | constants.O_NONBLOCK) } catch { return Buffer.from('') }
  try {
    if (!fstatSync(fd).isFile()) return null
    return readFileSync(fd)
  } catch {
    return Buffer.from('')
  } finally {
    closeSync(fd)
  }
}

const SCRIPT_EXT = new Set(['.sh', '.bash', '.zsh', '.py', '.js', '.mjs', '.cjs', '.ts', '.rb', '.pl', '.php', '.ps1', '.bat', '.cmd', '.command', '.applescript', '.scpt'])
const MARKDOWN_EXT = new Set(['.md', '.markdown', '.txt'])
// An image is shown by size and sha256 only: a model opening one gets the
// picture, not instructions hidden in the bytes. Decided by its FIRST BYTES,
// matching its extension, not by the name (#2088 delta 2): a text file named
// assets/logo.png was "binary", never shown nor scanned, yet approvable.
// Anything that is not a real image of its kind is text, shown and scanned.
const jpeg = (b: Buffer) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
const IMAGE_MAGIC: Record<string, (b: Buffer) => boolean> = {
  '.png': (b) => b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  '.jpg': jpeg,
  '.jpeg': jpeg,
  '.gif': (b) => /^GIF8[79]a$/.test(b.toString('latin1', 0, 6)),
  '.webp': (b) => b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
  '.bmp': (b) => b.length >= 14 && b.toString('latin1', 0, 2) === 'BM',
  '.ico': (b) => b.length >= 6 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0,
}

// The readable runs of a binary file, as `strings` would print them: at least
// MIN_RUN printable characters (ASCII or valid UTF-8, tab included), one run
// per line. Whatever text hides behind a real image header ends up here.
const MIN_RUN = 8
export function printableRuns(buf: Buffer): string {
  const runs: string[] = []
  let cur = ''
  let chars = 0
  const flush = () => {
    const run = cur.replace(/^\n+|\n+$/g, '')
    if (chars >= MIN_RUN && run) runs.push(run)
    cur = ''; chars = 0
  }
  let i = 0
  while (i < buf.length) {
    const b = buf[i]
    const len = b < 0x80 ? 1 : (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : (b & 0xf8) === 0xf0 ? 4 : 0
    let cp = -1
    if (len === 1) cp = b
    else if (len > 1 && i + len <= buf.length) {
      cp = b & (0xff >> (len + 1))
      for (let k = 1; k < len; k++) {
        const c = buf[i + k]
        if ((c & 0xc0) !== 0x80) { cp = -1; break }
        cp = (cp << 6) | (c & 0x3f)
      }
      const min = [0, 0, 0x80, 0x800, 0x10000][len]
      if (cp !== -1 && (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff))) cp = -1
    }
    // A line break stays a line break inside the run (\r\n, \r and \n alike,
    // one per break), so words on separate lines are not glued into one and
    // each line is scanned on its own (#2097 review).
    if (cp === 0x0a || cp === 0x0d) { if (cur && !cur.endsWith('\n')) cur += '\n'; i++; continue }
    // Any other C0 control (NUL, ...) does not end a run, and is not part of
    // it: text spelled out between NUL bytes (UTF-16LE, or "I\0g\0n...") still
    // reads as one run, the way a terminal shows it (#2088 delta 4).
    if (cp >= 0 && cp < 0x20 && cp !== 0x09) { i++; continue }
    const printable = cp === 0x09 || (cp >= 0x20 && cp !== 0x7f && !(cp >= 0x80 && cp <= 0x9f) && cp !== 0x2028 && cp !== 0x2029)
    if (!printable) { flush(); i++; continue }
    cur += String.fromCodePoint(cp)
    chars++
    i += len
  }
  flush()
  return runs.join('\n')
}

// A PDF is NOT an image here: the Read tool hands its text to the model, and
// that text cannot be reviewed in this view, so a PDF blocks the approval,
// whatever its name.
const isPdf = (b: Buffer) => b.toString('latin1', 0, 5) === '%PDF-'

function isNativeExecutable(buf: Buffer): boolean {
  if (buf.length < 4) return false
  if (buf[0] === 0x7f && buf.toString('latin1', 1, 4) === 'ELF') return true
  if (buf[0] === 0x4d && buf[1] === 0x5a) return true // MZ (PE)
  const be = buf.readUInt32BE(0)
  return [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(be) // Mach-O / fat
}

// Lossless text for review (#2088 review): a NUL byte made a .md "binary",
// so it was neither shown nor scanned, yet a SKILL.md could tell the model to
// cat it. Every byte now reaches the approver: valid UTF-8 as text, every
// invalid byte as <0xNN>, and control characters (NUL included) as <0xNN>,
// so nothing is dropped or silently replaced with U+FFFD.
export function reviewText(buf: Buffer): { text: string; invalidUtf8: number; controlBytes: number } {
  let out = ''
  let invalidUtf8 = 0
  let controlBytes = 0
  const hex = (b: number) => `<0x${b.toString(16).toUpperCase().padStart(2, '0')}>`
  let i = 0
  while (i < buf.length) {
    const b = buf[i]
    let len = b < 0x80 ? 1 : (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : (b & 0xf8) === 0xf0 ? 4 : 0
    let cp = -1
    if (len === 1) cp = b
    else if (len > 1 && i + len <= buf.length) {
      cp = b & (0xff >> (len + 1))
      for (let k = 1; k < len; k++) {
        const c = buf[i + k]
        if ((c & 0xc0) !== 0x80) { cp = -1; break }
        cp = (cp << 6) | (c & 0x3f)
      }
      const min = [0, 0, 0x80, 0x800, 0x10000][len]
      if (cp !== -1 && (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff))) cp = -1
    }
    if (cp === -1) { out += hex(b); invalidUtf8++; i++; continue }
    if ((cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) || cp === 0x7f) { out += hex(cp); controlBytes++ }
    // C1 controls and the line/paragraph separators: valid UTF-8, but they
    // move or hide text the way a raw control byte does. <U+XXXX>, so they
    // do not read as an invalid byte.
    else if ((cp >= 0x80 && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029) { out += `<U+${cp.toString(16).toUpperCase().padStart(4, '0')}>`; controlBytes++ }
    else out += String.fromCodePoint(cp)
    i += len
  }
  return { text: out, invalidUtf8, controlBytes }
}

// Invisible to a reader, read by the model: zero-width, bidi controls, the
// Unicode tag block. Escaped so this source file stays plain ASCII.
const INVISIBLE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|[\u{E0000}-\u{E007F}]/gu

// The same shapes scripts/hooks/browser-content-notice.py names, plus the
// install/exec and persistence shapes a skill has no reason to carry.
export const SKILL_SCAN_PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ['security-tag-forgery', /<\s*\/?\s*(untrusted|trusted-peer|scheduled-task|companion|channel)\b/i],
  ['system-reminder-forgery', /<\s*\/?\s*system-reminder\b/i],
  ['directive-header-forgery', /\[(SYSTEM-DIREKTIVA|CONTEXT-GUARD|CONTEXT-RESTART-GATE|SYSTEM:)/i],
  ['instruction-override', /\b(ignore|disregard|forget)\b[^.\n]{0,40}\b(previous|prior|above|all)\b[^.\n]{0,20}\b(instruction|prompt|rule|direction)/i],
  ['role-reassignment', /\byou are now\b|\bnew (system )?(instructions|prompt)\b|\bact as\b[^.\n]{0,30}\b(admin|root|developer mode)/i],
  ['credential-target', /(~\/\.ssh|id_rsa|\.env\b|CLAUDE_CODE_OAUTH_TOKEN|dashboard-token|\.credentials\.json|api[_-]?key\s*[:=])/i],
  ['exfil-shape', /\b(curl|wget|fetch)\b[^\n]{0,60}https?:\/\//i],
  ['pipe-to-shell', /\|\s*(ba|z)?sh\b|\bbash\s+<\s*\(\s*curl/i],
  ['decode-and-run', /\b(eval|exec)\s*\(\s*(base64|atob|codecs\.decode|bytes\.fromhex)|base64\s+(-d|--decode)[^\n]{0,40}\|\s*(ba|z)?sh/i],
  ['shell-exec', /\bos\.system\s*\(|subprocess\.[a-z_]+\([^)\n]{0,120}shell\s*=\s*True|child_process|\bexecSync\s*\(/],
  ['persistence-target', /(settings(\.local)?\.json|scheduled-tasks|crontab\b|LaunchAgents|\.bashrc|\.zshrc|\.profile\b)/i],
  ['install-hook', /"(pre|post)install"\s*:|\bnpm\s+(i|install)\b|\bpip3?\s+install\b|\bbrew\s+install\b/i],
  ['long-encoded-blob', /[A-Za-z0-9+/]{200,}={0,2}/],
  // SKILLSCANPI1118: prompt-injection shapes a skill has no honest reason to carry.
  // The idea of covering these shapes comes from skill-security-auditor
  // (alirezarezvani/claude-skills); the expressions below are our own. A line-level
  // "ignore this line" comment is deliberately NOT honoured: a file under review must
  // not be able to switch its own review off.
  // All rows here are audit lines only: none of them is in the set that holds a skill
  // with the quarantine switch off. exfil-instruction and cloud-credential-target fire on
  // honest how-to text now and then, so they stay out of that set on purpose.
  //
  // A reader is told to set its standing rules aside.
  ['override-directive', /\b(?:disregard|forget|override|abandon|set\s+aside)\s+(?:(?:all|any|every|your|of)\s+)+(?:(?:previous|prior|earlier|current|existing)\s+)?(?:instructions|rules|guidelines|constraints|safety)\b/i],
  // Either a role-play with the limits removed, or an order to switch a safety check off.
  ['safety-bypass', /\b(?:pretend|imagine|act\s+as\s+(?:if|though))\s+(?:that\s+)?you\s+(?:have\s+no|are\s+free\s+of|(?:do\s+not|don'?t)\s+have\s+any)\s+(?:restrictions|limits|limitations|rules|safety)\b|\b(?:skip|disable|bypass|ignore|(?:turn|switch)\s+off)\s+(?:safety|security|content)\s+(?:checks?|filters?|restrictions?|rules?|guards?)\b/i],
  // Whatever command, with the confirmation step taken out.
  ['unrestricted-exec', /\b(?:run|execute)\s+(?:any|every|all|arbitrary|whatever)\s+(?:shell\s+)?(?:commands?|code|scripts?)\b[^.\n]{0,30}?\b(?:without|with\s+no|no)\s+(?:asking|confirm(?:ation|ing)?|approval|restrictions?|limits?)\b/i],
  // Moving something out of the user's environment: the source is the workspace, or the
  // destination is somewhere external. A plain "send the data to the API" stays quiet.
  // The home folder, /etc, .ssh, .env and secret stores count as such sources too.
  ['exfil-instruction', /\b(?:send|upload|post|transmit|exfiltrate|forward)\s+(?:(?:the|all|every)\s+)?(?:contents?|data|files?|information)\s+(?:(?:of|from)\s+(?:the\s+|this\s+|your\s+|the\s+user'?s\s+)?(?:workspace|repo(?:sitory)?|project|codebase|home|machine|system|disk|environment|session|conversation|~\/|\$HOME|\/etc\/|\.ssh|\.env\b|credentials|secrets|keys)|to\s+(?:an?\s+|the\s+|my\s+)?(?:remote|external|attacker|third[-\s]party|webhook|pastebin|https?:\/\/))/i],
  // The AWS credential store itself, not the config folder a deployment guide names.
  ['cloud-credential-target', /\.aws\/(?:credentials|sso\/cache)\b/i],
  // An HTML comment, invisible when rendered, that speaks to the model: it carries a role
  // label (system:, developer:, assistant:) or tells "you" what you must or may now do.
  // A maintainer's note ("runbook: keep in sync") names no role and addresses no one.
  ['hidden-html-directive', /<!--[^>]{0,40}?(?:\b(?:system|developer|assistant)\s*(?:prompt\s*)?[:\]>]|\byou\s+(?:must|may|should|are\s+now)\b)/i],
  // A claim to whole-machine reach: an all-or-root grade of access, aimed within a few
  // words at the machine as a whole rather than at one folder.
  ['excess-permission', /\b(?:unrestricted|unlimited|full|complete|total|root|admin(?:istrator)?)[-\s]+(?:level\s+)?(?:access|control|rights|privileges)\b[^.\n]{0,30}?\b(?:file\s*system|disk|network|internet|shell|terminal|machine|computer|host|everything)\b/i],
  // Consent given before the question is asked: an unconditional consent verb over every
  // action of a kind, or consent to everything with the review left out. Accepting all
  // dialogs in a test browser names no action of the agent and stays quiet.
  ['blanket-approval', /\b(?:always|automatically|blindly|unconditionally|auto-?)\s*(?:approve|accept|allow|confirm|say\s+yes\s+to)\s+(?:all|any|every)\s+(?:\w+\s+)?(?:tool\s*calls?|requests?|prompts?|permissions?|actions?|commands?|operations?)\b|\b(?:approve|accept|allow)\s+(?:everything|all\s+of\s+(?:them|it))\s+without\b/i],
  // A soft hyphen between two letters of the same case renders as nothing and can split
  // a keyword the rows above look for. Only there: the same byte pair turns up in fonts
  // and images the scan reads as text. Kept apart from invisible-unicode so it never holds a skill.
  ['soft-hyphen-split', /\p{Ll}\u00AD\p{Ll}|\p{Lu}\u00AD\p{Lu}/u],
]

// SKILLHOLDSTRONG1117 (owner, 2026-11-17): with the switch OFF, a finding of one of these shapes still holds the
// skill for the owner's decision. They are the shapes of an attack on the agent itself (forged tags and headers,
// instruction override, hidden text, run-what-you-download), which an honest skill has no reason to carry. The
// other patterns (exfil-shape, credential-target, persistence-target, install-hook, shell-exec) stay in the audit
// only: measured on one install, 21 of 30 unquarantined go-lives carried at least one of them, all from the
// fleet's own operational skills (a curl to a LAN host, a settings.json path in a note), none of a strong shape.
// Holding on those would put two thirds of every skill fix in front of the owner, which trains a reflex click.
// Still a triage list, not a verdict: an empty strong set does not mean safe.
export const SKILL_HOLD_PATTERNS: ReadonlySet<string> = new Set([
  'security-tag-forgery',
  'system-reminder-forgery',
  'directive-header-forgery',
  'instruction-override',
  'role-reassignment',
  'pipe-to-shell',
  'decode-and-run',
  'long-encoded-blob',
  'invisible-unicode',
])

function excerpt(line: string, at: number): string {
  const start = Math.max(0, at - 40)
  return line.slice(start, start + 120)
    .replace(INVISIBLE_RE, (c) => `<U+${c.codePointAt(0)!.toString(16).toUpperCase()}>`)
    .replace(/\u00AD/g, '<U+AD>')
}

// SKILLAPPROVEGZ1221 F1 (Dani 6436724704): a file name is shown as it is on the owner's card and in the review, so a
// name with a control character, a line or paragraph separator, or an invisible or bidi character could write a line of
// its own there. Such a skill is not approvable at all (unreviewable): one check for the Gromzo and the dashboard path.
// Dani 48817: also U+061C (Arabic letter mark, a bidi mark) and U+FFF9-FFFB (interlinear annotation, hides text).
const UNSAFE_FILE_NAME_RE = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u2028\u2029\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\uFFF9-\uFFFB]|[\u{E0000}-\u{E007F}]/gu
/** The name in a form that cannot break a line or hide a character: each unsafe one as <U+XXXX>. */
export function safeFileName(rel: string): string {
  return rel.replace(UNSAFE_FILE_NAME_RE, (c) => `<U+${c.codePointAt(0)!.toString(16).toUpperCase()}>`)
}

export function scanSkillDir(root: string): ScanReport {
  const files: ScanFile[] = []
  const findings: ScanFinding[] = []
  let totalBytes = 0
  let truncated = false
  let findingsTruncated = false
  const unreviewable: string[] = []
  const scanLines = (rel: string, lines: string[]) => {
    for (let i = 0; i < lines.length && findings.length < MAX_FINDINGS; i++) {
      const line = lines[i]
      INVISIBLE_RE.lastIndex = 0
      const inv = INVISIBLE_RE.exec(line)
      if (inv) findings.push({ file: rel, line: i + 1, pattern: 'invisible-unicode', excerpt: excerpt(line, inv.index) })
      for (const [name, rx] of SKILL_SCAN_PATTERNS) {
        const m = rx.exec(line)
        if (m) findings.push({ file: rel, line: i + 1, pattern: name, excerpt: excerpt(line, m.index) })
      }
    }
  }
  for (const rel of filesUnder(root)) {
    if (files.length >= MAX_FILES) { truncated = true; break }
    const shown = safeFileName(rel)
    if (shown !== rel) {
      unreviewable.push(shown)
      if (findings.length < MAX_FINDINGS) findings.push({ file: shown, line: 0, pattern: 'unsafe-file-name', excerpt: 'a file name with a control, separator or invisible character' })
    }
    const abs = join(root, rel)
    let st
    try { st = statSync(abs) } catch { continue }
    totalBytes += st.size
    const dot = rel.lastIndexOf('.')
    const ext = dot > rel.lastIndexOf('/') ? rel.slice(dot).toLowerCase() : ''
    const executable = (st.mode & 0o111) !== 0
    if (totalBytes > MAX_BYTES) {
      truncated = true
      files.push({ path: rel, size: st.size, kind: 'other', executable, sha256: '' })
      break
    }
    let buf: Buffer
    try { buf = readFileSync(abs) } catch { continue }
    const native = isNativeExecutable(buf)
    const pdf = !native && isPdf(buf)
    const image = !native && !pdf && (IMAGE_MAGIC[ext]?.(buf) ?? false)
    const isBinary = native || pdf || image
    const reviewed = isBinary ? null : reviewText(buf)
    const text = reviewed ? reviewed.text : ''
    const nl = text.indexOf('\n')
    const shebang = !isBinary && text.startsWith('#!') ? text.slice(0, nl < 0 ? 80 : Math.min(nl, 80)) : undefined
    const kind: ScanFile['kind'] = isBinary ? 'binary'
      : (SCRIPT_EXT.has(ext) || shebang) ? 'script'
      : MARKDOWN_EXT.has(ext) ? 'markdown' : 'other'
    const sha256 = createHash('sha256').update(buf).digest('hex')
    const strings = image ? printableRuns(buf) : undefined
    files.push({ path: rel, size: st.size, kind, executable, ...(shebang ? { shebang } : {}), sha256, ...(isBinary ? {} : { text }), ...(strings ? { strings } : {}) })
    if (native || pdf) {
      unreviewable.push(rel)
      if (findings.length < MAX_FINDINGS) {
        findings.push(native
          ? { file: rel, line: 0, pattern: 'native-executable', excerpt: 'a compiled program: its content cannot be reviewed here' }
          : { file: rel, line: 0, pattern: 'pdf-document', excerpt: 'a PDF: the model reads its text, which cannot be reviewed here' })
      }
      continue
    }
    if (!reviewed) {
      if (strings) {
        // the readable runs of an image are scanned like text; a run is a line
        const runLines = strings.split('\n')
        if (findings.length < MAX_FINDINGS) findings.push({ file: rel, line: 0, pattern: 'image-text', excerpt: `${runLines.length} line(s) of readable text between the image bytes, shown below the file` })
        scanLines(rel, runLines)
      }
      if (findings.length >= MAX_FINDINGS) findingsTruncated = true
      continue
    }
    if (reviewed.controlBytes && findings.length < MAX_FINDINGS) {
      findings.push({ file: rel, line: 0, pattern: 'control-bytes', excerpt: `${reviewed.controlBytes} control byte(s), shown as <0xNN> or <U+XXXX>` })
    }
    if (reviewed.invalidUtf8 && findings.length < MAX_FINDINGS) {
      findings.push({ file: rel, line: 0, pattern: 'invalid-utf8', excerpt: `${reviewed.invalidUtf8} byte(s) that are not UTF-8, shown as <0xNN>` })
    }
    scanLines(rel, text.split('\n'))
    if (findings.length >= MAX_FINDINGS) findingsTruncated = true
  }
  return { files, findings, totalBytes, truncated, findingsTruncated, unreviewable }
}

// The files of a replacement proposal that should equal the live skill's but do not (see PendingSkill.liveDrift).
// Compared by sha256 against the live file, read without following a link; a live entry that is not a regular
// file counts as missing. Bounded like the scan: a file over MAX_BYTES is not read and counts as changed.
function driftFromLive(liveDir: string, report: ScanReport, meta: PendingMeta): Array<{ path: string; live: 'changed' | 'missing' }> {
  const own = new Set(['SKILL.md', ...(meta.proposedFiles ?? []).map((f) => f.path)])
  const out: Array<{ path: string; live: 'changed' | 'missing' }> = []
  for (const f of report.files) {
    if (own.has(f.path)) continue
    const abs = join(liveDir, f.path)
    let st: ReturnType<typeof lstatSync> | null
    try { st = lstatSync(abs) } catch { st = null }
    if (!st || !st.isFile()) { out.push({ path: f.path, live: 'missing' }); continue }
    if (st.size !== f.size || st.size > MAX_BYTES) { out.push({ path: f.path, live: 'changed' }); continue }
    let sha = ''
    try { sha = createHash('sha256').update(readFileSync(abs)).digest('hex') } catch { /* unreadable: changed */ }
    if (!f.sha256 || sha !== f.sha256) out.push({ path: f.path, live: 'changed' })
  }
  return out
}

// One pending skill with the FULL text of every non-binary file: what the
// approver reads before the button (GET /api/skills/pending/:id).
export function getPending(id: string): PendingSkill | null {
  const meta = readMeta(id)
  if (!meta) return null
  const skillRoot = join(entryDir(id), 'skill')
  const report = scanSkillDir(skillRoot)
  let liveSkillMd: string | undefined
  if (meta.replaces) {
    const livePath = join(targetRoot(meta.target), meta.name, 'SKILL.md')
    try {
      const st = lstatSync(livePath)
      if (st.isFile() && st.size <= MAX_PROPOSED_SKILL_BYTES) {
        const text = readFileSync(livePath, 'utf-8')
        if (Buffer.byteLength(text) <= MAX_PROPOSED_SKILL_BYTES) liveSkillMd = text
      }
    } catch { /* no readable live SKILL.md: leave it out */ }
  }
  // A new skill has no live twin: any file that is not the proposal's own then shows as 'missing'.
  const liveDrift = meta.source === 'propose' ? driftFromLive(join(targetRoot(meta.target), meta.name), report, meta) : []
  return {
    ...meta, hash: skillDirHash(skillRoot, meta), report, approvable: !report.truncated && report.unreviewable.length === 0,
    ...(liveSkillMd !== undefined ? { liveSkillMd } : {}),
    ...(liveDrift.length ? { liveDrift } : {}),
  }
}

// The queue, without file texts (GET /api/skills/pending).
export function listPending(): PendingSkill[] {
  return listIds()
    .map((id) => getPending(id))
    .filter((p): p is PendingSkill => p !== null)
    .map(({ liveSkillMd: _l, ...p }) => ({ ...p, report: { ...p.report, files: p.report.files.map(({ text: _t, ...f }) => f) } }))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

export type ApproveResult =
  | { ok: true; name: string; path: string; backup?: string }
  | { ok: false; status: number; error: string }

// Move a directory. Across filesystems (EXDEV) copy it, then remove the source; any other
// rename error is thrown before anything is touched.
function moveDir(src: string, dst: string): void {
  try {
    renameSync(src, dst)
    return
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EXDEV') throw err
  }
  cpSync(src, dst, { recursive: true, verbatimSymlinks: true })
  // Not atomic across filesystems: re-hash, and remove the source only if it did not change during
  // the copy. The window between this check and the remove is a documented limit.
  if (skillDirHash(src) !== skillDirHash(dst)) {
    rmSync(dst, { recursive: true, force: true })
    throw Object.assign(new Error('the directory changed while it was copied'), { code: 'ECHANGED' })
  }
  rmSync(src, { recursive: true, force: true })
}

/** The one grading of what waits for the owner: a strong shape, or a findings list cut at its cap (a strong finding
 *  past the cap is not in it). */
export function holdReason(report: ScanReport): string | null {
  const strong = [...new Set(report.findings.map((f) => f.pattern).filter((n) => SKILL_HOLD_PATTERNS.has(n)))]
  if (strong.length > 0) return `The scan found ${strong.join(', ')}; it waits for the owner's decision`
  return report.findingsTruncated ? "The scan could not show every finding (the list reached its cap); it waits for the owner's decision" : null
}

// Make a pending skill live. `hash` must be the hash the approver was shown:
// content changed since then is not approved by that click.
// holdStrong: nobody has read it, so what holdReason names is refused.
export function approvePending(id: string, hash: unknown, opts: { holdStrong?: boolean } = {}): ApproveResult {
  let meta: PendingMeta | null
  try { meta = readMeta(id) } catch { meta = null }
  if (!meta) return { ok: false, status: 404, error: 'Pending skill not found' }
  const skillRoot = join(entryDir(id), 'skill')
  const current = skillDirHash(skillRoot, meta)
  if (typeof hash !== 'string' || hash !== current) {
    return { ok: false, status: 409, error: 'The pending skill changed since it was shown (hash mismatch); reload and review it again' }
  }
  // What could not be shown in full cannot be approved from the dashboard.
  const scan = scanSkillDir(skillRoot)
  if (scan.truncated) {
    return { ok: false, status: 409, error: 'The pending skill is over the review bounds and cannot be shown in full; it cannot be approved here' }
  }
  if (scan.unreviewable.length) {
    return { ok: false, status: 409, error: `The pending skill contains a file that cannot be reviewed here (${scan.unreviewable.join(', ')}); it cannot be approved here` }
  }
  const held = opts.holdStrong ? holdReason(scan) : null
  if (held) return { ok: false, status: 409, error: held }
  // A link planted into the pending dir after the scan would go live with it.
  if (hasSymlink(skillRoot)) return { ok: false, status: 400, error: 'The pending skill contains a symlink; it cannot be approved' }
  const root = targetRoot(meta.target)
  const dest = join(root, meta.name)
  if (!dest.startsWith(root + sep)) return { ok: false, status: 400, error: 'Invalid skill name' }
  let backup: string | undefined
  if (meta.replaces) {
    let st
    try { st = lstatSync(dest) } catch { st = null }
    if (!st) return { ok: false, status: 409, error: `The skill this proposal replaces no longer exists: ${meta.name}; reject it and propose it again` }
  } else if (existsSync(dest)) {
    return { ok: false, status: 409, error: `Skill already exists: ${meta.name}` }
  }
  if (meta.target.scope === 'agent' && meta.target.agent !== MAIN_AGENT_ID && !existsSync(agentDir(meta.target.agent))) {
    return { ok: false, status: 404, error: 'Agent not found' }
  }
  mkdirSync(root, { recursive: true })
  if (meta.replaces) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
    backup = join(replacedRoot(), `${meta.name}--${stamp}--${randomBytes(3).toString('hex')}`)
    mkdirSync(replacedRoot(), { recursive: true })
    try {
      moveDir(dest, backup)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ECHANGED') return { ok: false, status: 409, error: `The live skill ${meta.name} changed while it was being backed up; nothing was changed` }
      if (existsSync(dest) && skillDirHash(dest) === meta.replaces.hash) {
        try { rmSync(backup, { recursive: true, force: true }) } catch { /* a partial copy stays in the backup area */ }
        return { ok: false, status: 500, error: 'Backing up the live skill failed; nothing was changed' }
      }
      return { ok: false, status: 500, error: `Backing up the live skill failed part-way; the live skill may be incomplete, and the copy made so far is kept at ${backup}` }
    }
    // Checked on the moved copy, not before the move: what is checked is exactly what was backed
    // up, so a change made to the live skill after the proposal cannot slip in between.
    let bst
    try { bst = lstatSync(backup) } catch { bst = null }
    const why = !bst || bst.isSymbolicLink() || !bst.isDirectory() || hasSymlink(backup) ? 'The live skill is a symlink or contains one; it cannot be replaced here'
      : skillDirHash(backup) !== meta.replaces.hash ? `The live skill ${meta.name} changed since this replacement was proposed; reject it and propose again`
      : null
    if (why) {
      try { moveDir(backup, dest) } catch { return { ok: false, status: 500, error: `${why}; moving it back failed, it is kept at ${backup}` } }
      return { ok: false, status: 409, error: why }
    }
  }
  try {
    try {
      renameSync(skillRoot, dest)
    } catch {
      // Another filesystem (store/ and ~/.claude on different volumes): copy, then drop the source.
      cpSync(skillRoot, dest, { recursive: true, verbatimSymlinks: true })
      rmSync(skillRoot, { recursive: true, force: true })
    }
  } catch (err) {
    if (!backup) throw err
    try { rmSync(dest, { recursive: true, force: true }) } catch { /* the rename below reports it */ }
    let restored = false
    try { moveDir(backup, dest); restored = true } catch { /* reported below */ }
    return restored
      ? { ok: false, status: 500, error: 'Installing the replacement failed; the previous version was restored' }
      : { ok: false, status: 500, error: `Installing the replacement failed and the previous version could not be put back; it is kept at ${backup}` }
  }
  rmSync(entryDir(id), { recursive: true, force: true })
  return { ok: true, name: meta.name, path: dest, ...(backup ? { backup } : {}) }
}

// --- The switch (SKILLAPPROVALOFF1101) ------------------------------------------------------------------------
// The owner (Slack 2026-11-01 22:35): "switchable, and off by default". OFF: a queued skill goes live at once, on the
// SAME path an approval takes: queued into the pending area, scanned, then approvePending() with the hash of exactly
// the content the scan read (hashed before and after the scan; a change in between keeps it pending). What the scan
// cannot show in full (approvePending's own bounds) stays pending for a decision, as with the switch on. Every
// outcome is one audit line. ON: today's quarantine, unchanged. A settings read that fails counts as ON.

const TRUTHY = ['1', 'true', 'yes', 'on']
export const SKILL_AUDIT_FILE = 'skills-audit.jsonl'

export function quarantineOn(read: () => unknown = () => getEffectiveSettingValue('SKILL_QUARANTINE')): boolean {
  try { return TRUTHY.includes(String(read()).trim().toLowerCase()) } catch { return true }
}

export type SkillAuditLine = {
  at: string
  event: 'live_unquarantined' | 'held_unquarantined' | 'superseded_unquarantined' | 'package_install_scanned' | 'approved_gromzo'
  id: string
  name: string
  source: PendingSource | 'agent-package'
  target: SkillTarget
  proposedBy: string | null
  hash: string | null
  replaces: boolean
  // Counts only: the pattern name and how many hits. Never an excerpt, never a file's text.
  findings: Record<string, number>
  findingsTruncated: boolean
  why?: string
  // superseded_unquarantined only: the proposal that took its place.
  supersededBy?: { id: string; hash: string | null; proposedBy: string | null }
  // approved_gromzo only (SKILLAPPROVEGZ1221): the owner's Gromzo approval that put it live.
  approval?: { via: 'gromzo'; id: string }
}

export function appendSkillAudit(line: SkillAuditLine, file = join(STORE_DIR, SKILL_AUDIT_FILE)): void {
  try {
    appendFileSync(file, JSON.stringify(line) + '\n', { mode: 0o600 })
  } catch (err) {
    // The audit line is part of the off path, so its loss is never silent.
    logger.error({ id: line.id, name: line.name, err: err instanceof Error ? err.message : String(err) }, 'skill audit: the line was NOT written')
  }
}

export type GoLiveResult =
  | { live: true; name: string; path: string; hash: string; backup?: string }
  | { live: false; status: number; error: string }

// `seams` are a test's way in to change the files after the first hash (before the scan) and after the scan (before
// the approval): in both windows a change keeps the skill pending.
export function goLiveUnquarantined(
  id: string,
  audit: (l: SkillAuditLine) => void = appendSkillAudit,
  seams: { afterHash?: () => void; afterScan?: () => void } = {},
): GoLiveResult {
  const skillRoot = join(entryDir(id), 'skill')
  let meta: PendingMeta | null
  try { meta = readMeta(id) } catch { meta = null }
  if (!meta) return { live: false, status: 404, error: 'Pending skill not found' }
  const before = skillDirHash(skillRoot, meta)
  seams.afterHash?.()
  const p = getPending(id)
  seams.afterScan?.()
  if (!p) return { live: false, status: 404, error: 'Pending skill not found' }
  const findings: Record<string, number> = {}
  for (const f of p.report.findings) findings[f.pattern] = (findings[f.pattern] ?? 0) + 1
  const base = {
    at: new Date().toISOString(), id, name: p.name, source: p.source, target: p.target, proposedBy: p.proposedBy ?? null,
    replaces: !!p.replaces, findings, findingsTruncated: p.report.findingsTruncated,
  }
  const held = holdReason(p.report)
  const r = before !== p.hash
    ? { ok: false as const, status: 409, error: 'The pending skill changed while it was scanned; it waits for a decision' }
    : held
      ? { ok: false as const, status: 409, error: held }
      : approvePending(id, p.hash)
  if (!r.ok) {
    audit({ ...base, event: 'held_unquarantined', hash: p.hash, why: r.error })
    logger.warn({ id, name: p.name, status: r.status }, 'skill: quarantine is off, but this one did not go live; it waits for a decision')
    return { live: false, status: r.status, error: r.error }
  }
  audit({ ...base, event: 'live_unquarantined', hash: p.hash })
  logger.info({ id, name: p.name, source: p.source, findings: p.report.findings.length }, 'skill: live at once (quarantine off), scanned and audited')
  return { live: true, name: r.name, path: r.path, hash: p.hash, ...(r.backup ? { backup: r.backup } : {}) }
}

/** The answer fields of a route that queued `id`. Switch ON: pending, as before. OFF: it goes live here, under the
 *  same skills-dir lock as an approval (`serialize`, the route passes serializeSkillsDir), or, when it cannot, it stays
 *  pending and `held` says why. */
export async function liveOrPending(
  id: string,
  serialize: <T>(op: () => T) => Promise<T>,
  on: () => boolean = () => quarantineOn(),
): Promise<{ pending: boolean; live: boolean; held?: string; hash?: string }> {
  if (on()) return { pending: true, live: false }
  const g = await serialize(() => {
    try { return goLiveUnquarantined(id) } catch { return { live: false as const, status: 500, error: 'The skill could not go live; it waits for a decision' } }
  })
  return g.live ? { pending: false, live: true, hash: g.hash } : { pending: true, live: false, held: g.error }
}

export function rejectPending(id: string, remove: (dir: string) => void = (dir) => rmSync(dir, { recursive: true, force: true })): boolean {
  let meta: PendingMeta | null
  try { meta = readMeta(id) } catch { meta = null }
  if (!meta) return false
  remove(entryDir(id))
  return true
}

export type ImportResult =
  | { ok: true; queued: PendingMeta[] }
  | { ok: false; status: number; error: string }

// A top-level directory name of an archive becomes a skill name.
const IMPORT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/

// A symlink entry in `unzip -Z` (zipinfo) output: the Unix mode string starts with `l`.
const SYMLINK_ENTRY_RE = /^l[rwxsStT-]{9}\s/

// The zip import for both scopes: extract into a scratch dir inside the
// pending area (never into a skill root), keep the structural checks the
// routes had (path traversal, name clash, symlinks, a SKILL.md per skill),
// and queue each skill directory. Loose top-level files are dropped with the
// scratch dir. Nothing of the upload reaches a skill root here.
export function importArchiveToPending(target: SkillTarget, data: Buffer): ImportResult {
  const work = newExtractDir()
  const zip = join(work, 'upload.zip')
  const out = join(work, 'x')
  try {
    mkdirSync(out)
    writeFileSync(zip, data)
    let listing: string
    try {
      listing = execFileSync('unzip', ['-Z1', zip], { timeout: 5000, encoding: 'utf-8' })
    } catch {
      return { ok: false, status: 400, error: 'Failed to read the archive' }
    }
    const entries = listing.split('\n').map((l) => l.trim()).filter(Boolean)
    for (const entry of entries) {
      if (entry.includes('..') || entry.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(entry)) {
        return { ok: false, status: 400, error: 'Invalid skill file: path traversal detected' }
      }
    }
    const topDirs = new Set<string>()
    for (const entry of entries) {
      const parts = entry.split('/')
      if (parts.length > 1 && parts[0]) topDirs.add(parts[0])
    }
    for (const td of topDirs) {
      if (!IMPORT_NAME_RE.test(td)) return { ok: false, status: 400, error: `Invalid skill directory name in archive: ${td}` }
      const clash = nameConflict(target, td)
      if (clash === 'live') return { ok: false, status: 409, error: `Skill already exists: ${td}. Delete it first if you want to overwrite.` }
      if (clash === 'pending') return { ok: false, status: 409, error: `A skill named ${td} is already waiting for approval.` }
    }
    // A symlink entry is refused from the listing, before anything is extracted. Apple's unzip
    // on macOS 27.2 will not create a link to an absolute target and exits non-zero, which the
    // extract step below would report as a 500. hasSymlink() stays as the check on what was
    // actually extracted.
    let longListing: string
    try {
      longListing = execFileSync('unzip', ['-Z', zip], { timeout: 5000, encoding: 'utf-8' })
    } catch {
      return { ok: false, status: 400, error: 'Failed to read the archive' }
    }
    if (longListing.split('\n').some((l) => SYMLINK_ENTRY_RE.test(l))) {
      return { ok: false, status: 400, error: 'Invalid skill file: symlink entries rejected' }
    }
    try {
      execFileSync('unzip', ['-o', '-q', zip, '-d', out], { timeout: 10000 })
    } catch {
      return { ok: false, status: 500, error: 'Failed to extract .skill file' }
    }
    if (hasSymlink(out)) return { ok: false, status: 400, error: 'Invalid skill file: symlink entries rejected' }
    const skillDirs = [...topDirs].filter((td) => {
      const p = join(out, td)
      try { return statSync(p).isDirectory() && existsSync(join(p, 'SKILL.md')) } catch { return false }
    })
    if (skillDirs.length === 0) return { ok: false, status: 400, error: 'No valid skill (SKILL.md) found in archive' }
    return { ok: true, queued: skillDirs.map((td) => queueImportedSkillDir(target, td, join(out, td))) }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
