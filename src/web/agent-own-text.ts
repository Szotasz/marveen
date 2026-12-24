/**
 * The part of an agent's CLAUDE.md that is about this agent: without the rules Marveen puts into every one.
 *
 * Those come in two shapes: `<!-- BEGIN GENERATED: ... -->` blocks refreshed on every start, and sections put after
 * the agent's own text at creation (claudeMdFixedSections in agent-scaffold.ts), known by their headings. The soul block is the
 * exception: it is marked as generated, but holds the agent's own SOUL.md.
 *
 * model-suggest-own-text.test.ts runs the list below against those sections in both languages, so a new one that is
 * missing here fails there.
 */
const COPIED_SECTIONS = [
  // Hungarian
  'memoria rendszer',
  'utemezett feladatok',
  'ontanulas es skill rendszer',
  'idokezeles',
  'mcp-toolok deferred betoltese',
  'uj ismeretlen sender elso uzenete',
  'flotta-szabalyok',
  // English
  'memory system',
  'scheduled tasks',
  'self-learning and the skill system',
  'time handling',
  'deferred loading of mcp tools',
  "a new unknown sender's first message",
  'fleet rules',
]

/** The id in a generated block's marker line, or null for any other line. */
function markerId(line: string, kind: 'BEGIN' | 'END'): string | null {
  const start = `<!-- ${kind} GENERATED: `
  if (!line.startsWith(start) || !line.includes('-->')) return null
  return /^[\w-]+/.exec(line.slice(start.length))?.[0] ?? null
}

/**
 * The lines outside the generated blocks, the soul block kept. A begin marker whose end is missing drops nothing.
 * Line by line, not one pattern over the whole file: this runs on the dashboard's event loop, and a broken marker made
 * such a pattern backtrack for seconds.
 */
function withoutGeneratedBlocks(lines: string[]): string[] {
  const lastEnd = new Map<string, number>()
  lines.forEach((line, i) => {
    const id = markerId(line, 'END')
    if (id) lastEnd.set(id, i)
  })
  const kept: string[] = []
  let block: string | null = null
  lines.forEach((line, i) => {
    if (block) {
      if (markerId(line, 'END') === block) block = null
      return
    }
    const id = markerId(line, 'BEGIN')
    if (id && id !== 'soul' && (lastEnd.get(id) ?? -1) > i) block = id
    else kept.push(line)
  })
  return kept
}

/** Lower case without accents: older agents carry both "Memoria" and "Memória". */
function foldHeading(heading: string): string {
  return heading.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim()
}

/**
 * Whether a folded heading is one of the shared sections: by its start, so a shorter or a longer heading counts too
 * ("Flotta-szabályok", "Flotta-szabályok (MEGSZEGHETETLEN)").
 */
export function isCopiedSection(title: string): boolean {
  return COPIED_SECTIONS.some(s => title.startsWith(s))
}

/**
 * `md` without the sections whose folded heading `drop` answers true for. A "# " or "## " section runs up to the next
 * "# " or "## " heading (the two count as one level: a CLAUDE.md is a "# name" line over "## " sections); a "### " part
 * runs up to the next heading of any of the three. A "#" line inside a code fence is no heading. `drop` also gets the
 * heading line as written; it is not asked about the headings inside a section already dropped.
 */
export function dropSections(md: string, drop: (title: string, line: string) => boolean): string {
  const kept: string[] = []
  let inFence = false
  let droppedLevel = 0
  for (const line of md.split('\n')) {
    if (/^\s*```/.test(line)) inFence = !inFence
    const heading = inFence ? null : /^(#{1,3}) (.*)$/.exec(line)
    if (heading) {
      const level = heading[1].length === 3 ? 3 : 2
      if (droppedLevel && level <= droppedLevel) droppedLevel = 0
      if (!droppedLevel && drop(foldHeading(heading[2]), line)) droppedLevel = level
    }
    if (!droppedLevel) kept.push(line)
  }
  return kept.join('\n')
}

export function agentOwnText(claudeMd: string): string {
  return dropSections(withoutGeneratedBlocks(claudeMd.split('\n')).join('\n'), isCopiedSection)
}
