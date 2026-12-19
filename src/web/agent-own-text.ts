/**
 * The part of an agent's CLAUDE.md that is about this agent: without the rules Marveen puts into every one.
 *
 * Those come in two shapes: `<!-- BEGIN GENERATED: ... -->` blocks refreshed on every start, and sections copied word for
 * word from the creation prompt (agent-scaffold.ts, agent-scaffold-en.ts), known by their headings. The soul block is the
 * exception: it is marked as generated, but holds the agent's own SOUL.md.
 *
 * model-suggest-own-text.test.ts runs the list below against both creation prompts, so a new copied section that is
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

const GENERATED_BLOCK = /<!-- BEGIN GENERATED: (?!soul\b)([\w-]+)[^\n]*-->[\s\S]*?<!-- END GENERATED: \1 -->\n?/g

/** Lower case without accents: older agents carry both "Memoria" and "Memória". */
function foldHeading(heading: string): string {
  return heading.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim()
}

export function agentOwnText(claudeMd: string): string {
  const own: string[] = []
  let inFence = false
  let copied = false
  for (const line of claudeMd.replace(GENERATED_BLOCK, '').split('\n')) {
    if (/^\s*```/.test(line)) inFence = !inFence
    const heading = inFence ? null : /^#{1,2} (.*)$/.exec(line)
    if (heading) {
      const title = foldHeading(heading[1])
      copied = COPIED_SECTIONS.some(s => title.startsWith(s))
    }
    if (!copied) own.push(line)
  }
  return own.join('\n')
}
