/**
 * Counts what the PreToolUse gates DENY, per rule and agent.
 *
 * A denial reaches the transcript as the error result of the denied call:
 * "PreToolUse:<tool> hook error: <deny text>". hook-failure-scan.ts does not see it
 * (that one reads gates that crashed), so a rule that denies harmless calls all day
 * shows up nowhere.
 *
 * A deny text can quote the denied command, and a command can hold a secret. So no part
 * of the text leaves this module: a record carries a rule name, an agent and a time. The
 * rule name is a code that stands in the gates' own sources, or a fixed label below;
 * anything else is UNKNOWN_RULE.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { PROJECT_ROOT } from '../config.js'
import { encodeClaudeProjectDir } from '../claude-project-dir.js'
import { AGENTS_BASE_DIR, listAllAgentNames } from './agent-config.js'
import { DEFAULT_WINDOW_MS, transcriptRoots, walkTranscripts, type TranscriptRoot } from './hook-failure-scan.js'

export interface HookDenial {
  rule: string
  agent: string
  timestamp: string
}

export interface HookDenialScan {
  denials: HookDenial[]
  rootsScanned: number
  filesScanned: number
  filesSkippedByAge: number
  filesUnreadable: number
}

export const UNKNOWN_RULE = '(no rule code)'

const DENIAL_HEAD = /^PreToolUse:\S+ hook error: /
const RULE_CODE = /\b[A-Z][A-Z0-9]{4,}[0-9]{3,4}\b/g

// Deny texts that name no rule code of their own, by how they start.
const LABELS: [RegExp, string][] = [
  [/^Kulso halozati hivas Bash-bol TILTVA/, 'bash-egress-gate'],
  [/^Egress TILTOTT/, 'egress-gate'],
  [/^Egress-engedelylista TILTOTT/, 'egress-allowlist-gate'],
  [/^Self-pace /, 'self-pace-gate'],
  [/^Email-kuldes /, 'email-send-gate'],
  [/^DB-iro kapu: belso hiba/, 'db-write-gate (fail-closed)'],
]

/** Every rule code named in the sources under scripts/: the only codes a report may print. */
export function knownRuleCodes(dir = join(PROJECT_ROOT, 'scripts')): Set<string> {
  const codes = new Set<string>()
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile() || !/\.(?:mjs|py|sh)$/.test(e.name)) continue
    for (const code of readFileSync(join(e.parentPath, e.name), 'utf-8').match(RULE_CODE) ?? []) codes.add(code)
  }
  return codes
}

export function ruleOf(denyText: string, codes: ReadonlySet<string>): string {
  const label = LABELS.find(([re]) => re.test(denyText))
  if (label) return label[1]
  return denyText.match(RULE_CODE)?.find((c) => codes.has(c)) ?? UNKNOWN_RULE
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join(' ')
}

/** The denials on ONE transcript line, with the id of the denied call. */
export function parseHookDenialLine(
  line: string, codes: ReadonlySet<string>,
): { id: string; rule: string; timestamp: string }[] {
  // Cheap reject before JSON.parse: transcript lines are large and most are no denial.
  if (!line.includes('PreToolUse:')) return []
  let obj: { type?: unknown; timestamp?: unknown; message?: { content?: unknown } } | null
  try {
    obj = JSON.parse(line)
  } catch {
    return []
  }
  const content = obj?.message?.content
  if (obj?.type !== 'user' || typeof obj.timestamp !== 'string' || !Array.isArray(content)) return []
  const out: { id: string; rule: string; timestamp: string }[] = []
  for (const b of content) {
    if (b?.type !== 'tool_result' || b.is_error !== true || typeof b.tool_use_id !== 'string') continue
    const text = resultText(b.content)
    const head = DENIAL_HEAD.exec(text)
    if (head) out.push({ id: b.tool_use_id, rule: ruleOf(text.slice(head[0].length), codes), timestamp: obj.timestamp })
  }
  return out
}

/**
 * The denials of the window (default 7 days), oldest first. Unlike the failure report, the
 * window applies to each record's own time: a daily count from a long session would
 * otherwise reach back past it. A call is counted once, also when a resumed session
 * copied its record into a second transcript.
 */
export function scanHookDenials(
  opts: {
    sinceMs?: number; now?: number; roots?: TranscriptRoot[]; codes?: ReadonlySet<string>; agentNames?: string[]
  } = {},
): HookDenialScan {
  const cutoff = (opts.now ?? Date.now()) - (opts.sinceMs ?? DEFAULT_WINDOW_MS)
  const codes = opts.codes ?? knownRuleCodes()
  // Agents may share one transcript root, so the working-directory folder names the agent first.
  const byFolder = new Map(
    (opts.agentNames ?? listAllAgentNames()).map((n) => [encodeClaudeProjectDir(join(AGENTS_BASE_DIR, n)), n]),
  )
  const { records, ...counts } = walkTranscripts(
    { cutoff, roots: opts.roots ?? transcriptRoots() },
    (line, root, _file, real) => {
      const found = parseHookDenialLine(line, codes)
      if (found.length === 0) return null
      const folder = real.split(sep).find((part) => byFolder.has(part))
      return { found, agent: folder ? byFolder.get(folder)! : root.agent }
    },
  )
  const seen = new Set<string>()
  const denials: HookDenial[] = []
  for (const { found, agent } of records) {
    for (const { id, rule, timestamp } of found) {
      if (!(Date.parse(timestamp) >= cutoff) || seen.has(id)) continue
      seen.add(id)
      denials.push({ rule, agent, timestamp })
    }
  }
  denials.sort((a, b) => a.timestamp.localeCompare(b.timestamp))
  return { denials, ...counts }
}
