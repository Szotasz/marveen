// INBOXREQUEUENOTE1208 (#3355 review N1), router level: a signed owner-voice row (channel-inbound) that
// requeueDeliveredOpenForAgent put back is delivered by the REAL router tick through the REAL envelope, and it
// carries OWNER_REDELIVERY_NOTE before the owner block. A signed owner row delivered for the first time in the same
// tick carries no note. The row store is a real database with a real signing key in a temp store; only the session
// side (tmux) is faked, nothing is typed anywhere.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const TMP = mkdtempSync(join(tmpdir(), 'requeue-owner-note-'))

vi.mock('../web/delivery-progress-runtime.js', () => ({ scheduleDeliveryProgressCheck: vi.fn() }))

const sent = vi.hoisted(() => ({ calls: [] as Array<{ session: string; text: string }> }))

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  STORE_DIR: TMP,
  MAIN_AGENT_ID: 'orin',
  SUBAGENT_TELEGRAM_WAKE_ENABLED: false,
}))

vi.mock('../web/voice-directive.js', () => ({
  resolveAgentChannelStateDir: () => '/tmp/none',
}))

vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-config.js')>()),
  readAgentRemoteHost: () => null,
  readAgentVoiceConfig: () => ({ responseMode: 'text' }),
  readAgentWorksourceChannel: () => false,
  readAgentPullDelivery: () => false,
  isKnownAgent: () => false,
  readAgentChannelProvider: () => null,
}))

vi.mock('../web/agent-process.js', () => ({
  withTmuxBatch: (fn: () => unknown) => fn(),
  clearFeedbackModalAndRecheck: () => false,
  agentSessionName: (name: string) => `agent-${name}`,
  isSessionReadyForPrompt: vi.fn(async () => true),
  clearStaleParkedInput: vi.fn(async () => false),
  sendPromptToSession: vi.fn(async (session: string, text: string) => { sent.calls.push({ session, text }); return 'sent' as const }),
  sessionExistsOnHost: () => true,
  capturePane: () => '',
}))

vi.mock('../web/voice-modality.js', () => ({
  setLastInboundModality: vi.fn(),
}))

vi.mock('../web/main-agent.js', () => ({
  MAIN_CHANNELS_SESSION: 'orin-channels',
}))

vi.mock('../web/telegram-inbox-wake.js', () => ({
  maybeWakeSubAgentsForTelegram: vi.fn(),
}))

const sig = await import('../inbound-sig.js')
const { initDatabase, getDb, createAgentMessage, markMessageDelivered, requeueDeliveredOpenForAgent } = await import('../db.js')
const { OWNER_REDELIVERY_NOTE, classifyAgentMessage } = await import('../web/agent-message-wrap.js')
const { COORDINATOR_AGENT_ID } = await import('../channel-coordinator/ingest.js')
const { runMessageRouterTick } = await import('../web/message-router.js')
import type { AgentMessage } from '../db.js'

const row = (id: number) => getDb().prepare('SELECT * FROM agent_messages WHERE id = ?').get(id) as AgentMessage

beforeAll(() => {
  process.env.NODE_ENV = 'test'
  expect(sig.ensureInboundSigKey(TMP)).not.toBeNull()
})
afterAll(() => { rmSync(TMP, { recursive: true, force: true }) })
beforeEach(() => {
  initDatabase(':memory:')
  sent.calls.length = 0
})

describe('a signed owner-voice row put back by requeueDeliveredOpenForAgent', () => {
  it('goes out as owner voice with the owner redelivery note before the block; a first delivery has none', async () => {
    const back = createAgentMessage(COORDINATOR_AGENT_ID, 'dex', 'owner: send the offer once').id
    expect(markMessageDelivered(back)).toBe(true)
    expect(requeueDeliveredOpenForAgent('dex')).toEqual([back])
    // the server granted this redelivery: the row is still owner voice (its signature covers created_at, so no
    // timestamp is rewritten here)
    expect(classifyAgentMessage(row(back))?.category).toBe('channel-inbound')
    const first = createAgentMessage(COORDINATOR_AGENT_ID, 'dex', 'owner: a fresh question').id

    await runMessageRouterTick()
    if (sent.calls.length < 2) await runMessageRouterTick()

    const toBack = sent.calls.find((c) => c.text.includes('owner: send the offer once'))
    const toFirst = sent.calls.find((c) => c.text.includes('owner: a fresh question'))
    expect(toBack && toFirst).toBeTruthy()

    const note = toBack!.text.indexOf(OWNER_REDELIVERY_NOTE)
    expect(note).toBeGreaterThan(-1)
    expect(note).toBeLessThan(toBack!.text.indexOf('owner: send the offer once'))
    expect(toBack!.text).toContain('<channel')

    expect(toFirst!.text).not.toContain(OWNER_REDELIVERY_NOTE)
    expect(toFirst!.text).not.toContain('ujrakezbesites')
    expect(toFirst!.text).toContain('<channel')
  })
})
