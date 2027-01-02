import { describe, it, expect, vi } from 'vitest'

// HEARTBEATMAILCMD1215 (#3574 review 6390054584): formatMailCheckLine is pinned on its own; this pins the wiring, that
// the built heartbeat prompt carries the install's HEARTBEAT_MAIL_CHECK command and not the default MCP line.
const CMD = 'python3 /opt/x/scripts/gmail.py unread --hours 2 --json'
vi.mock('../config.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../config.js')>()), HEARTBEAT_MAIL_CHECK: CMD }))

describe('buildAgentPrompt with HEARTBEAT_MAIL_CHECK set', () => {
  it('names the configured mail command in the prompt', async () => {
    const { buildAgentPrompt } = await import('../heartbeat.js')
    const prompt = buildAgentPrompt({
      timestamp: new Date('2026-12-17T10:00:00Z'),
      calendar: { ok: true, events: [] },
      kanban: { urgent: 0, in_progress: 0, waiting: 0, urgentLabels: [], waitingLabels: [] },
      system: { dbSizeMB: 1, dbWarning: false },
      tasks: { count: 0, nextRun: null },
    })
    expect(prompt).toContain(CMD)
    expect(prompt).not.toContain('MCP-n keresztul')
  })
})
