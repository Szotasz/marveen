// VOICETOKENLEAK1101 (Dani 64894 (1)): a hand-back assignee name may hold a space or accents ("Kovács Anna"). The
// recipe quotes it, so the helper gets ONE assignee, not two words. Run for real.
//
// The main agent's OWN escalation no longer reassigns to the owner (operator rule, 2026-12-24 07:45: a card
// needing the owner's decision stays with the main agent, never gets assigned to the owner directly) -- see
// kanban-dispatch-instructions.test.ts for that path. The remaining assign-on-escalation path is a sub-agent
// handing a card back to the main agent, so this test exercises the quoting there instead, with a main-agent id
// that itself holds a space.
import { describe, it, expect, vi } from 'vitest'

vi.mock('../config.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../config.js')>()), MAIN_AGENT_ID: 'Kovács Anna' }))

const { kanbanMoveInstructions } = await import('../web/routes/kanban.js')
const { runRecipeLine } = await import('./helpers/kanban-recipe.js')

describe('a sub-agent hands a card back to a main agent whose id has a space', () => {
  it('the assign line sends the whole name as one assignee', async () => {
    const out = kanbanMoveInstructions('abc123', 'cody')
    const line = out.split('\n').find((l) => l.includes('marveen-api.sh kanban-assign abc123 '))!
    expect(line).toBeDefined()
    const sent = await runRecipeLine(line)
    expect([sent.method, sent.url, sent.body]).toEqual(['PUT', '/api/kanban/abc123', { assignee: 'Kovács Anna', actor: 'cody' }])
  })
})
