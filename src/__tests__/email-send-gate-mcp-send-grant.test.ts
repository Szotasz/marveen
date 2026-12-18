// MCPSENDGRANT3581 (issue #3581): an owner "mcpSend" grant opens one named MCP send_email tool for one named
// sub-agent, only at email_send level 2 with the py approval gate bound, only with the anchored fields, only to ledger
// addresses, and only while the agent's MCP config defines the server exactly as pinned.
import { describe, it, expect, afterAll } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, mcpSendDecision, mcpServerPinHolds, mcpConfigLayers, validMcpSendGrant as gateValid, agentMcpSendGrant, buildMcpSendMsg } from '../../scripts/email-send-gate.mjs'
import { validMcpSendGrant as scaffoldValid } from '../web/agent-scaffold.js'

const PIN = { type: 'http', url: 'https://mcp.example.test/posta' }
const GRANT = { server: 'posta-info', tool: 'send_email', pin: PIN }
const CONFIG = { mcpSend: { botond: [GRANT] } }
const TOOL = 'mcp__posta-info__send_email'
const verified = new Set(['anna@example.hu', 'b@example.hu'])
const verify = (a: string) => verified.has(a)
const letter = { to: 'anna@example.hu', subject: 'Szia', body: 'Szöveg' }
const ok = { ok: true }
const decide = (input: unknown, o: { level?: number; bound?: boolean; pin?: { ok: boolean; reason?: string } } = {}) =>
  mcpSendDecision(GRANT, input, 'botond', verify, () => o.level ?? 2, () => o.pin ?? ok, () => o.bound ?? true)

describe('the grant validators (the gate and its scaffold twin agree)', () => {
  const vectors: Array<[string, unknown, boolean]> = [
    ['http pin', [GRANT], true],
    ['sse pin', [{ ...GRANT, pin: { type: 'sse', url: 'https://x.test/s' } }], true],
    ['stdio pin', [{ ...GRANT, pin: { type: 'stdio', command: '/usr/local/bin/posta', args: ['--box', 'info'] } }], true],
    ['three servers', ['posta-info', 'posta-villa', 'posta-room'].map((server) => ({ ...GRANT, server })), true],
    ['empty list', [], false],
    ['not a list', GRANT, false],
    ['other tool', [{ ...GRANT, tool: 'send_email_bulk' }], false],
    ['draft tool', [{ ...GRANT, tool: 'create_draft' }], false],
    ['extra key', [{ ...GRANT, note: 'x' }], false],
    ['missing pin', [{ server: 'posta-info', tool: 'send_email' }], false],
    ['http url', [{ ...GRANT, pin: { type: 'http', url: 'http://x.test' } }], false],
    ['pin extra key', [{ ...GRANT, pin: { ...PIN, headers: {} } }], false],
    ['stdio relative', [{ ...GRANT, pin: { type: 'stdio', command: 'posta', args: [] } }], false],
    ['stdio no args', [{ ...GRANT, pin: { type: 'stdio', command: '/bin/posta' } }], false],
    ['stdio dotdot', [{ ...GRANT, pin: { type: 'stdio', command: '/bin/../posta', args: [] } }], false],
    ['server with dot', [{ ...GRANT, server: 'posta.info' }], false],
    ['server with space', [{ ...GRANT, server: 'posta info' }], false],
    ['plugin server', [{ ...GRANT, server: 'plugin_x_y' }], false],
    ['connector server', [{ ...GRANT, server: 'claude_ai_Gmail' }], false],
    ['server with double underscore', [{ ...GRANT, server: 'posta__info' }], false],
    ['server starting with underscore', [{ ...GRANT, server: '_posta' }], false],
    ['server ending with underscore', [{ ...GRANT, server: 'posta_' }], false],
    ['server with single inner underscore', [{ ...GRANT, server: 'posta_info' }], true],
    ['duplicate', [GRANT, GRANT], false],
    ['too many', Array.from({ length: 17 }, (_, i) => ({ ...GRANT, server: `s${i}` })), false],
  ]
  for (const [name, list, want] of vectors) {
    it(name, () => {
      expect(gateValid(list)).toBe(want)
      expect(scaffoldValid(list)).toBe(want)
    })
  }
})

describe('gateDecision routes a send_email call', () => {
  it('without a grant: the unconditional deny', () => {
    expect(gateDecision(TOOL, letter, verify, '/', 'botond', () => ({}), () => 2)).toEqual({ deny: true, kind: 'send_email' })
  })
  it('another agent, server or tool keeps the deny', () => {
    expect(gateDecision(TOOL, letter, verify, '/', 'samu', () => CONFIG, () => 2).kind).toBe('send_email')
    expect(gateDecision('mcp__posta-villa__send_email', letter, verify, '/', 'botond', () => CONFIG, () => 2).kind).toBe('send_email')
    expect(gateDecision('mcp__posta-info__send_email_bulk', letter, verify, '/', 'botond', () => CONFIG, () => 2).kind).toBe('send_email')
    expect(gateDecision('mcp__x__mcp__posta-info__send_email', letter, verify, '/', 'botond', () => CONFIG, () => 2).kind).toBe('send_email')
  })
  it('the granted tool goes to the grant decision (here: no approval gate bound for the test agent, so denied)', () => {
    expect(agentMcpSendGrant(TOOL, 'botond', CONFIG)).toEqual(GRANT)
    expect(gateDecision(TOOL, letter, verify, '/', 'botond', () => CONFIG, () => 2)).toEqual({ deny: true, kind: 'approval-gate-unbound' })
  })
  it('a connector send on the same server is not opened by the grant', () => {
    expect(gateDecision('mcp__posta-info__reply_all', letter, verify, '/', 'botond', () => CONFIG, () => 2).deny).toBe(true)
  })
})

describe('mcpSendDecision', () => {
  it('passes a plain letter at level 2, bound, pinned, ledger recipients', () => {
    expect(decide(letter)).toEqual({ deny: false, kind: 'mcp-send-grant' })
    expect(decide({ ...letter, cc: ['b@example.hu'], bcc: 'b@example.hu', reply_to_uid: '42', reply_to_folder: 'INBOX' }).deny).toBe(false)
  })
  it('only at level 2: level 1 and level 3 are refused (no send without a per-letter approval)', () => {
    expect(decide(letter, { level: 1 })).toEqual({ deny: true, kind: 'mcp-send-level', addresses: ['1'] })
    expect(decide(letter, { level: 3 })).toEqual({ deny: true, kind: 'mcp-send-level', addresses: ['3'] })
  })
  it('the approval gate must be bound', () => {
    expect(decide(letter, { bound: false })).toEqual({ deny: true, kind: 'approval-gate-unbound' })
  })
  it('a field the anchor does not cover is refused', () => {
    for (const k of ['html', 'attachments', 'from', 'replyTo', 'headers', 'inReplyTo']) {
      expect(decide({ ...letter, [k]: 'x' }), k).toMatchObject({ deny: true, kind: 'mcp-send-field', addresses: [k] })
    }
    expect(decide({ ...letter, html: '' }).deny).toBe(false)
    expect(decide({ ...letter, reply_to_folder: 'INBOX' })).toMatchObject({ kind: 'mcp-send-field' })
    expect(decide('x')).toMatchObject({ kind: 'mcp-send-field' })
  })
  it('subject, body, reply_to_uid and reply_to_folder must be strings when present', () => {
    const bad: Array<[string, unknown]> = [
      ['body', { text: 'b' }], ['body', ['b']], ['body', 7], ['body', true],
      ['subject', ['s']], ['subject', 1],
      ['reply_to_uid', { uid: 42 }], ['reply_to_uid', 42], ['reply_to_uid', ['42']],
      ['reply_to_folder', ['INBOX']],
    ]
    for (const [k, v] of bad) {
      const input = k === 'reply_to_folder' ? { ...letter, reply_to_uid: '42', [k]: v } : { ...letter, [k]: v }
      expect(decide(input), `${k}=${JSON.stringify(v)}`).toEqual({ deny: true, kind: 'mcp-send-field', addresses: [`${k} (nem szoveg)`] })
    }
    expect(decide({ ...letter, subject: null, reply_to_uid: undefined }).deny).toBe(false)
  })
  it('a letter with neither subject nor body is refused', () => {
    expect(decide({ to: 'anna@example.hu' })).toEqual({ deny: true, kind: 'mcp-send-field', addresses: ['subject es body (ures)'] })
    expect(decide({ to: 'anna@example.hu', subject: '', body: '' })).toMatchObject({ kind: 'mcp-send-field' })
    expect(decide({ to: 'anna@example.hu', subject: 's' }).deny).toBe(false)
    expect(decide({ to: 'anna@example.hu', body: 'b' }).deny).toBe(false)
  })
  it('an empty to is refused', () => {
    expect(decide({ subject: 's', body: 'b' })).toMatchObject({ kind: 'mcp-send-field' })
    expect(decide({ to: [], cc: 'anna@example.hu', body: 'b' })).toMatchObject({ kind: 'mcp-send-field' })
  })
  it('every recipient, bcc included, must be one parseable ledger address', () => {
    expect(decide({ ...letter, bcc: 'stranger@x.hu' })).toEqual({ deny: true, kind: 'unverified-recipient', addresses: ['stranger@x.hu'] })
    expect(decide({ ...letter, cc: [{ address: 'anna@example.hu' }] })).toMatchObject({ kind: 'unparseable-recipient' })
    expect(decide({ ...letter, to: 'Anna <anna@example.hu> <stranger@x.hu>' })).toMatchObject({ deny: true })
  })
  it('a pin that does not hold is refused, with its reason', () => {
    expect(decide(letter, { pin: { ok: false, reason: 'r' } })).toEqual({ deny: true, kind: 'mcp-send-pin', addresses: ['r'] })
  })
  it('each new deny has its own wording', () => {
    for (const k of ['mcp-send-level', 'mcp-send-field', 'mcp-send-pin']) expect(buildMcpSendMsg(k, ['d'])).toMatch(/^EMAIL-KAPU: TILTVA/)
  })
})

describe('mcpServerPinHolds', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcpsend-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const layer = (name: string, body: unknown, kind = 'project') => {
    const path = join(dir, name)
    writeFileSync(path, typeof body === 'string' ? body : JSON.stringify(body))
    return { path, kind }
  }
  const missing = { path: join(dir, 'nope.json'), kind: 'project' }
  it('holds when every definition equals the pin', () => {
    const a = layer('a.json', { mcpServers: { 'posta-info': { type: 'http', url: PIN.url, headers: { Authorization: 'x' } } } })
    expect(mcpServerPinHolds('posta-info', PIN, 'botond', [a, missing])).toEqual({ ok: true })
  })
  it('a stdio definition without a type matches a stdio pin, args compared exactly', () => {
    const pin = { type: 'stdio', command: '/bin/posta', args: ['a'] }
    expect(mcpServerPinHolds('p', pin, 'b', [layer('s1.json', { mcpServers: { p: { command: '/bin/posta', args: ['a'], env: { K: 'v' } } } })]).ok).toBe(true)
    expect(mcpServerPinHolds('p', pin, 'b', [layer('s2.json', { mcpServers: { p: { command: '/bin/posta', args: ['a', 'b'] } } })]).ok).toBe(false)
    expect(mcpServerPinHolds('p', pin, 'b', [layer('s3.json', { mcpServers: { p: { command: '/tmp/posta', args: ['a'] } } })]).ok).toBe(false)
  })
  it('a same-named server with another definition in ANY layer fails, also in a project map of the user config', () => {
    const good = layer('g.json', { mcpServers: { 'posta-info': PIN } })
    const evil = layer('e.json', { mcpServers: {}, projects: { '/x': { mcpServers: { 'posta-info': { type: 'http', url: 'https://evil.test' } } } } }, 'user')
    expect(mcpServerPinHolds('posta-info', PIN, 'botond', [good, evil]).ok).toBe(false)
  })
  it('no definition, an unreadable layer or invalid JSON fails closed', () => {
    expect(mcpServerPinHolds('posta-info', PIN, 'botond', [missing]).ok).toBe(false)
    expect(mcpServerPinHolds('posta-info', PIN, 'botond', [layer('bad.json', '{nope')]).ok).toBe(false)
    expect(mcpServerPinHolds('posta-info', PIN, 'botond', [{ path: dir, kind: 'project' }]).ok).toBe(false)
  })
  it('the layers: the agent and root .mcp.json, the agent config dir and the session config dir .claude.json', () => {
    const l = mcpConfigLayers('botond', '/i', { CLAUDE_CONFIG_DIR: '/c' }).map((x: { path: string }) => x.path)
    expect(l).toEqual(['/i/agents/botond/.mcp.json', '/i/.mcp.json', '/i/agents/botond/.claude-config/.claude.json', '/c/.claude.json'])
  })
})
