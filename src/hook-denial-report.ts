// The pure core of scripts/hook-denials.ts: the daily table. Argument parsing is shared
// with the hook-failure report.
import type { HookDenial, HookDenialScan } from './web/hook-denial-scan.js'

export const USAGE = 'usage: npm run hook-denials -- [--days N] [--json]'

export interface DenialCount {
  /** Local calendar day, YYYY-MM-DD. */
  day: string
  rule: string
  count: number
  agents: Record<string, number>
}

function localDay(timestamp: string): string {
  const d = new Date(timestamp)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
}

/** One row per day and rule: newest day first, then the rule that denied most. */
export function countDenials(denials: HookDenial[]): DenialCount[] {
  const rows = new Map<string, DenialCount>()
  for (const d of denials) {
    const day = localDay(d.timestamp)
    const key = `${day} ${d.rule}`
    const row = rows.get(key) ?? { day, rule: d.rule, count: 0, agents: {} }
    row.count++
    row.agents[d.agent] = (row.agents[d.agent] ?? 0) + 1
    rows.set(key, row)
  }
  return [...rows.values()].sort((a, b) => b.day.localeCompare(a.day) || b.count - a.count || a.rule.localeCompare(b.rule))
}

export function renderDenials(scan: HookDenialScan, windowMs: number): string {
  const days = Number((windowMs / (24 * 60 * 60 * 1000)).toPrecision(3))
  const out = [
    `gate denials in the last ${days}d: ${scan.denials.length} ` +
    `(${scan.filesScanned} transcripts read, ${scan.filesSkippedByAge} older than the window, ` +
    `${scan.filesUnreadable} unreadable, ${scan.rootsScanned} transcript roots)`,
  ]
  let day = ''
  for (const row of countDenials(scan.denials)) {
    if (row.day !== day) {
      day = row.day
      out.push('', day)
    }
    const agents = Object.entries(row.agents).sort((a, b) => b[1] - a[1]).map(([a, n]) => `${a} ${n}`).join(', ')
    out.push(`  ${String(row.count).padStart(5)}  ${row.rule}  (${agents})`)
  }
  return out.join('\n')
}
