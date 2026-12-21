// SKILLAPPROVEGZ1221: the stored request behind a skill_approve approval: one quarantined skill (its pending id, name
// and directory hash), which the owner approves on the Gromzo app only and the server then puts live through
// approvePending with that very hash. This file holds what the Gromzo post, the filing and the consumer all need (the
// content check, the owner's text, the verified read of the stored spec); the filing, the consumer and the sweep are
// in skill-approve-approval.ts. The setting_change pattern (setting-change-spec.ts).
import { createHash } from 'node:crypto'
import { join, resolve, sep } from 'node:path'
import { getDb, type Approval } from '../db.js'
import { PENDING_ID_RE, SKILL_HOLD_PATTERNS, getPending, pendingRoot, safeFileName, targetRoot, type PendingSkill, type ScanFinding, type SkillTarget } from './skill-quarantine.js'
import { isRequesterName } from './permission-change-spec.js'
import { readContainedFile } from './safe-file.js'

export const SKILL_APPROVE_CATEGORY = 'skill_approve'

/** id, name, hash: the quarantined skill the owner approves (the hash binds its files). proposed_by: the agent that
 *  proposed it, null when the proposal carried none. replaces: a replacement of a live skill, not a new one. target:
 *  where it goes live (who sees it). proposed_by is the only card field the skill hash (skillDirHash) does not cover:
 *  the card shows the proposer recorded at filing (bound by this spec's content hash), and approvePending does not
 *  compare it, so a proposer changed since does not stop the skill going live. */
export interface SkillApproveSpec { id: string; name: string; hash: string; proposed_by: string | null; replaces: boolean; target: SkillTarget }

const sha256 = (v: string): string => createHash('sha256').update(v, 'utf8').digest('hex')
const SPEC_FIELDS = ['hash', 'id', 'name', 'proposed_by', 'replaces', 'target']
const NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,79}$/i

function targetProblem(t: unknown): boolean {
  if (typeof t !== 'object' || t === null || Array.isArray(t)) return true
  const o = t as Record<string, unknown>
  if (o.scope === 'global' || o.scope === 'project') return Object.keys(o).length !== 1
  return !(o.scope === 'agent' && Object.keys(o).length === 2 && isRequesterName(o.agent))
}

/** The first problem of a spec's CONTENT as an error text; null when it may be filed or applied (the consumer checks
 *  this after the hash too, as setting_change does). */
export function skillApproveSpecProblem(spec: unknown): string | null {
  if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) return 'spec must be an object'
  const s = spec as Record<string, unknown>
  if (Object.keys(s).sort().join(',') !== SPEC_FIELDS.join(',')) return 'spec must have exactly id, name, hash, proposed_by, replaces and target'
  if (typeof s.id !== 'string' || !PENDING_ID_RE.test(s.id)) return 'id must be a pending skill id'
  if (typeof s.name !== 'string' || !NAME_RE.test(s.name)) return 'name must be a skill name'
  if (typeof s.hash !== 'string' || !/^[0-9a-f]{64}$/.test(s.hash)) return 'hash must be a sha256 hex'
  if (s.proposed_by !== null && !isRequesterName(s.proposed_by)) return 'proposed_by must be an agent name or null'
  if (typeof s.replaces !== 'boolean') return 'replaces must be a boolean'
  if (targetProblem(s.target)) return 'target must be a skill target'
  return null
}

/** The spec of a quarantined skill as getPending read it now. */
export function skillApproveSpecOf(p: Pick<PendingSkill, 'id' | 'name' | 'hash' | 'proposedBy' | 'replaces' | 'target'>): SkillApproveSpec {
  const target: SkillTarget = p.target.scope === 'agent' ? { scope: 'agent', agent: p.target.agent } : { scope: p.target.scope }
  return { id: p.id, name: p.name, hash: p.hash, proposed_by: p.proposedBy ?? null, replaces: !!p.replaces, target }
}

/** The scan's findings as counts: the strong shapes (SKILL_HOLD_PATTERNS) and the audit-only ones, with the strong
 *  shapes' names (our own pattern names, never an excerpt or a file's text). */
export function scanSummary(report: Pick<PendingSkill['report'], 'findings' | 'findingsTruncated'>): { strong: number; audit: number; strongNames: string[]; truncated: boolean } {
  let strong = 0
  let audit = 0
  const names = new Set<string>()
  for (const f of report.findings) {
    if (SKILL_HOLD_PATTERNS.has(f.pattern)) { strong++; names.add(f.pattern) } else audit++
  }
  return { strong, audit, strongNames: [...names].sort(), truncated: report.findingsTruncated }
}

/** Item 6 (Samu 48944): the most strong findings shown by their line on the card; the rest counted. */
export const STRONG_LINES_SHOWN = 5
/** A strong finding's excerpt on the card: at most this many characters, then "...". */
export const STRONG_EXCERPT_CHARS = 100
/** A live (old) file larger than this is not read for the "also in the old version" mark. */
const OLD_FILE_MAX_BYTES = 1024 * 1024

/** The excerpt as the card shows it: cut by characters first, then every control, separator, bidi or invisible
 *  character as <U+XXXX> (safeFileName), so the excerpt can never write a line of its own or hide text. */
export function cardExcerpt(excerpt: string): string {
  const chars = Array.from(excerpt)
  const cut = chars.length > STRONG_EXCERPT_CHARS ? `${chars.slice(0, STRONG_EXCERPT_CHARS).join('')}...` : excerpt
  // Samu 6439053617: the excerpt is the line's last element, in quotes; a quote (and the backslash that escapes it)
  // inside it is escaped, so it cannot close the quote and add words that read as the server's.
  return safeFileName(cut.replace(/\\/g, '\\\\').replace(/"/g, '\\"'))
}

/** A regular file's lines under root/rel, null when rel leaves root, is not a regular file, or is too large.
 *  Dani F1 (49150): read through readContainedFile, so a link put in after the proposal (the proposal refuses a live
 *  skill with one) is not followed: the skill folder itself as a link, a link below it that points out of it (a
 *  `references` folder linked elsewhere), a link as the file; nor a FIFO, a hard link or a swap between check and read. */
function linesUnder(root: string, rel: string): string[] | null {
  const base = resolve(root)
  const file = resolve(base, rel)
  if (!file.startsWith(base + sep)) return null
  const read = readContainedFile(base, file, 'text')
  if (!read.ok || read.size > OLD_FILE_MAX_BYTES) return null
  return read.body.toString('utf-8').split(/\r?\n/)
}

/** For a replacement: the strong findings whose whole line (the quarantined file's line, not the excerpt) is also,
 *  exactly, a line of the same file in the live skill the replacement would overwrite. Empty for a new skill. */
export function strongInOld(p: Pick<PendingSkill, 'id' | 'name' | 'replaces' | 'target' | 'report'>): Set<ScanFinding> {
  const out = new Set<ScanFinding>()
  if (!p.replaces || !PENDING_ID_RE.test(p.id)) return out
  const quarantined = join(pendingRoot(), p.id, 'skill')
  const old = join(targetRoot(p.target), p.name)
  // Each file is read once, however many findings it has.
  const newFiles = new Map<string, string[] | null>()
  const oldFiles = new Map<string, Set<string> | null>()
  for (const f of p.report.findings) {
    if (!SKILL_HOLD_PATTERNS.has(f.pattern) || f.line < 1) continue
    if (!newFiles.has(f.file)) newFiles.set(f.file, linesUnder(quarantined, f.file))
    const line = newFiles.get(f.file)?.[f.line - 1]
    if (line === undefined) continue
    if (!oldFiles.has(f.file)) {
      const lines = linesUnder(old, f.file)
      oldFiles.set(f.file, lines ? new Set(lines) : null)
    }
    if (oldFiles.get(f.file)?.has(line)) out.add(f)
  }
  return out
}

function strongLines(report: Pick<PendingSkill['report'], 'findings'>, inOld: ReadonlySet<ScanFinding>, hu: boolean): string[] {
  const strong = report.findings.filter((f) => SKILL_HOLD_PATTERNS.has(f.pattern))
  const lines = strong.slice(0, STRONG_LINES_SHOWN).map((f) => {
    const where = f.line > 0 ? `${safeFileName(f.file)}:${f.line}` : safeFileName(f.file)
    // Everything the server says comes before the excerpt; the excerpt is the line's last element (Samu 6439053617).
    const old = inOld.has(f) ? (hu ? ' (a régi változatban is megvan)' : ' (also in the old version)') : ''
    return `${hu ? 'Erős találat' : 'Strong finding'}${old}: ${where} (${f.pattern}): "${cardExcerpt(f.excerpt)}"`
  })
  const more = strong.length - STRONG_LINES_SHOWN
  if (more > 0) lines.push(hu ? `És még ${more} erős találat.` : `And ${more} more strong findings.`)
  return lines
}

function targetText(t: SkillTarget, hu: boolean): string {
  if (t.scope === 'global') return hu ? 'globális (minden ügynök látja)' : 'global (every agent sees it)'
  if (t.scope === 'project') return hu ? 'a projekt mappája (minden ügynök látja)' : 'the project folder (every agent sees it)'
  return hu ? `csak ${t.agent}` : `${t.agent} only`
}

/** The owner's text: built from the stored spec and the quarantined skill's file list and scan, read when the hash
 *  still matched (verifiedSkillApprove). The proposal's own words (its reason, SKILL.md) are never on the card, except
 *  a strong finding's line, cut and escaped (cardExcerpt), which is part of the hashed skill. requestedBy: who filed
 *  the request, a registered agent name the caller declared (not verified, as setting_change's); inOld: the strong
 *  findings also in the old version (strongInOld). */
export function renderSkillApprove(spec: SkillApproveSpec, files: string[], report: Pick<PendingSkill['report'], 'findings' | 'findingsTruncated'>, hash: string, lang: 'hu' | 'en', requestedBy: string, inOld: ReadonlySet<ScanFinding> = new Set()): string {
  const hu = lang === 'hu'
  const s = scanSummary(report)
  const scan = hu
    ? `Ellenőrzés: ${s.strong + s.audit} lelet (erős: ${s.strong}, csak naplózott: ${s.audit})${s.strongNames.length ? `; erős minták: ${s.strongNames.join(', ')}` : ''}${s.truncated ? '; a lelet-lista csonka' : ''}.`
    : `Scan: ${s.strong + s.audit} findings (strong: ${s.strong}, audit only: ${s.audit})${s.strongNames.length ? `; strong shapes: ${s.strongNames.join(', ')}` : ''}${s.truncated ? '; the findings list is cut short' : ''}.`
  return [
    spec.replaces
      ? (hu ? `Skill cseréje: ${spec.name}` : `Replace a skill: ${spec.name}`)
      : (hu ? `Új skill: ${spec.name}` : `New skill: ${spec.name}`),
    hu
      ? `Javasolta: ${spec.proposed_by ?? 'nincs megnevezve'}.`
      : `Proposed by: ${spec.proposed_by ?? 'not named'}.`,
    hu
      ? `Kérte: ${requestedBy} (nem ellenőrzött: a kérő nevét semmi nem igazolja).`
      : `Requested by: ${requestedBy} (not verified: nothing confirms the requester).`,
    `${hu ? 'Hatókör' : 'Scope'}: ${targetText(spec.target, hu)}`,
    `${hu ? 'Fájlok' : 'Files'} (${files.length}): ${files.join(', ')}`,
    scan,
    ...strongLines(report, inOld, hu),
    hu
      ? 'Ha jóváhagyod: a skill pontosan ezzel a tartalommal élesedik, a karanténban látható fájlokkal. Ha közben megváltozott, nem élesedik.'
      : 'If you approve: the skill goes live with exactly this content, the files shown in quarantine. If it changed since, it does not go live.',
    `${hu ? 'Skill-hash' : 'Skill hash'}: ${spec.hash.slice(0, 12)}`,
    `${hu ? 'Ellenőrző kód' : 'Check code'}: ${hash.slice(0, 8)}`,
  ].join('\n')
}

/** The stored spec of a skill_approve approval, only while it still hashes to the approval's content hash and its
 *  content passes skillApproveSpecProblem. */
export function verifiedSkillApprove(approval: Approval): SkillApproveSpec | null {
  if (approval.category !== SKILL_APPROVE_CATEGORY || !approval.content_hash) return null
  const row = getDb().prepare('SELECT spec_json FROM skill_approve_specs WHERE approval_id = ?').get(approval.id) as { spec_json: string } | undefined
  if (!row || sha256(row.spec_json) !== approval.content_hash) return null
  let spec: unknown
  try { spec = JSON.parse(row.spec_json) } catch { return null }
  return skillApproveSpecProblem(spec) === null ? spec as SkillApproveSpec : null
}

/** The card text of a skill_approve request: its verified spec, and the quarantined skill read now, only while the
 *  skill still hashes to the spec's hash (a skill changed since the filing is never shown under the old hash). */
export function skillApproveCardText(approval: Approval, lang: 'hu' | 'en'): string | null {
  const spec = verifiedSkillApprove(approval)
  if (!spec || !approval.content_hash) return null
  let p: PendingSkill | null
  try { p = getPending(spec.id) } catch { p = null }
  if (!p || p.hash !== spec.hash || p.name !== spec.name || !p.approvable) return null
  return renderSkillApprove(spec, p.report.files.map((f) => f.path), p.report, approval.content_hash, lang, approval.agent_id, strongInOld(p))
}
