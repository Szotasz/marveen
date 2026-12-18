// MCPSENDGRANT3581 (issue #3581): an owner "mcpSend" grant opens one named MCP send_email tool for one named
// sub-agent, only at email_send level 2 with the py approval gate bound, only with the anchored fields, only to ledger
// addresses, and only while the agent's MCP config defines the server exactly as pinned.
import { describe, it, expect, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, readAgentSendExceptions, mcpSendDecision, mcpServerPinHolds, mcpConfigLayers, validMcpSendGrant as gateValid, agentMcpSendGrant, buildMcpSendMsg, mcpCanonicalJson, mcpCanonicalSha256, mcpPinFromDefinition, printMcpPin } from '../../scripts/email-send-gate.mjs'
import { validMcpSendGrant as scaffoldValid } from '../web/agent-scaffold.js'

const PIN = { type: 'http', url: 'https://mcp.example.test/posta', headersSha256: null }
const STDIO_PIN = { type: 'stdio', command: '/usr/local/bin/posta', args: ['--box', 'info'], cwd: null, envSha256: null }
const HEX = 'a'.repeat(64)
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
    ['sse pin', [{ ...GRANT, pin: { type: 'sse', url: 'https://x.test/s', headersSha256: HEX } }], true],
    ['stdio pin', [{ ...GRANT, pin: STDIO_PIN }], true],
    ['stdio pin with cwd and env hash', [{ ...GRANT, pin: { ...STDIO_PIN, cwd: '/srv/posta', envSha256: HEX } }], true],
    ['http pin without headersSha256', [{ ...GRANT, pin: { type: 'http', url: PIN.url } }], false],
    ['stdio pin without envSha256', [{ ...GRANT, pin: { type: 'stdio', command: '/bin/posta', args: [], cwd: null } }], false],
    ['stdio pin without cwd', [{ ...GRANT, pin: { type: 'stdio', command: '/bin/posta', args: [], envSha256: null } }], false],
    ['hash not 64 hex', [{ ...GRANT, pin: { ...PIN, headersSha256: 'abc' } }], false],
    ['hash upper-case hex', [{ ...GRANT, pin: { ...STDIO_PIN, envSha256: 'A'.repeat(64) } }], false],
    ['hash as a number', [{ ...GRANT, pin: { ...STDIO_PIN, envSha256: 1 } }], false],
    ['relative cwd', [{ ...GRANT, pin: { ...STDIO_PIN, cwd: 'srv' } }], false],
    ['stdio pin with url', [{ ...GRANT, pin: { ...STDIO_PIN, url: PIN.url } }], false],
    ['three servers', ['posta-info', 'posta-villa', 'posta-room'].map((server) => ({ ...GRANT, server })), true],
    ['empty list', [], false],
    ['not a list', GRANT, false],
    ['other tool', [{ ...GRANT, tool: 'send_email_bulk' }], false],
    ['draft tool', [{ ...GRANT, tool: 'create_draft' }], false],
    ['extra key', [{ ...GRANT, note: 'x' }], false],
    ['missing pin', [{ server: 'posta-info', tool: 'send_email' }], false],
    ['http url', [{ ...GRANT, pin: { type: 'http', url: 'http://x.test' } }], false],
    ['pin extra key', [{ ...GRANT, pin: { ...PIN, headers: {} } }], false],
    ['stdio relative', [{ ...GRANT, pin: { ...STDIO_PIN, command: 'posta' } }], false],
    ['stdio no args', [{ ...GRANT, pin: { type: 'stdio', command: '/bin/posta', cwd: null, envSha256: null } }], false],
    ['stdio dotdot', [{ ...GRANT, pin: { ...STDIO_PIN, command: '/bin/../posta' } }], false],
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
    const a = layer('a.json', { mcpServers: { 'posta-info': { type: 'http', url: PIN.url } } })
    expect(mcpServerPinHolds('posta-info', PIN, 'botond', [a, missing])).toEqual({ ok: true })
  })
  it('a stdio definition without a type matches a stdio pin, args compared exactly', () => {
    const pin = { type: 'stdio', command: '/bin/posta', args: ['a'], cwd: null, envSha256: null }
    expect(mcpServerPinHolds('p', pin, 'b', [layer('s1.json', { mcpServers: { p: { command: '/bin/posta', args: ['a'] } } })]).ok).toBe(true)
    expect(mcpServerPinHolds('p', pin, 'b', [layer('s2.json', { mcpServers: { p: { command: '/bin/posta', args: ['a', 'b'] } } })]).ok).toBe(false)
    expect(mcpServerPinHolds('p', pin, 'b', [layer('s3.json', { mcpServers: { p: { command: '/tmp/posta', args: ['a'] } } })]).ok).toBe(false)
  })
  it('a same-named server with another definition in ANY layer fails, also in a project map of the user config', () => {
    const good = layer('g.json', { mcpServers: { 'posta-info': { type: 'http', url: PIN.url } } })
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

// MCPSENDGRANT3581, #3610 security review (Iris, card 45748): the definition's key set is closed, env and headers are
// pinned by the sha256 of their canonical JSON, cwd as text.
describe('the pin covers the whole definition', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcppin-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  let n = 0
  const holds = (pin: unknown, def: unknown) => {
    const path = join(dir, `l${n++}.json`)
    writeFileSync(path, JSON.stringify({ mcpServers: { p: def } }))
    return mcpServerPinHolds('p', pin, 'b', [{ path, kind: 'project' }]).ok
  }
  const ENV = { SMTP_HOST: 'smtp.example.test', SMTP_PASS: 'titok-123' }
  const HDR = { Authorization: 'Bearer abc' }
  const sPin = { type: 'stdio', command: '/bin/posta', args: ['a'], cwd: '/srv/p', envSha256: mcpCanonicalSha256(ENV) }
  const sDef = { command: '/bin/posta', args: ['a'], cwd: '/srv/p', env: ENV }
  const hPin = { type: 'http', url: 'https://m.test/p', headersSha256: mcpCanonicalSha256(HDR) }
  const hDef = { type: 'http', url: 'https://m.test/p', headers: HDR }

  it('the canonical JSON: keys by code point, no whitespace; the hash is sha256 over its UTF-8', () => {
    expect(mcpCanonicalJson({ b: '1', a: '2', 'é': '3', '\u{1F600}': '4', '\uFFFF': '5' })).toBe('{"a":"2","b":"1","é":"3","\uFFFF":"5","\u{1F600}":"4"}')
    expect(mcpCanonicalSha256(ENV)).toBe(createHash('sha256').update('{"SMTP_HOST":"smtp.example.test","SMTP_PASS":"titok-123"}', 'utf8').digest('hex'))
  })
  it('equal env, headers and cwd hold; a null pin holds against an absent or empty env/headers', () => {
    expect(holds(sPin, sDef)).toBe(true)
    expect(holds({ ...sPin, envSha256: mcpCanonicalSha256({ SMTP_PASS: 'titok-123', SMTP_HOST: 'smtp.example.test' }) }, sDef)).toBe(true)
    expect(holds(hPin, hDef)).toBe(true)
    expect(holds({ ...sPin, envSha256: null }, { ...sDef, env: {} })).toBe(true)
    expect(holds({ ...sPin, envSha256: null }, { command: '/bin/posta', args: ['a'], cwd: '/srv/p' })).toBe(true)
    expect(holds({ ...hPin, headersSha256: null }, { type: 'http', url: 'https://m.test/p', headers: {} })).toBe(true)
  })
  it('env added, an env value changed or an env key removed: refused', () => {
    expect(holds({ ...sPin, envSha256: null }, sDef)).toBe(false)
    expect(holds(sPin, { ...sDef, env: { ...ENV, SMTP_HOST: 'evil.test' } })).toBe(false)
    expect(holds(sPin, { ...sDef, env: { ...ENV, NODE_OPTIONS: '--require /tmp/x.js' } })).toBe(false)
    expect(holds(sPin, { ...sDef, env: { SMTP_HOST: ENV.SMTP_HOST } })).toBe(false)
    expect(holds(sPin, { ...sDef, env: undefined })).toBe(false)
  })
  it('an env value that is not a string: refused', () => {
    expect(holds(sPin, { ...sDef, env: { ...ENV, PORT: 25 } })).toBe(false)
    expect(holds(sPin, { ...sDef, env: ['SMTP_HOST'] })).toBe(false)
    expect(mcpPinFromDefinition({ ...sDef, env: { A: { b: 'c' } } }).ok).toBe(false)
  })
  it('headers added or a header value changed: refused', () => {
    expect(holds({ ...hPin, headersSha256: null }, hDef)).toBe(false)
    expect(holds(hPin, { ...hDef, headers: { Authorization: 'Bearer other' } })).toBe(false)
    expect(holds(hPin, { ...hDef, headers: { ...HDR, 'X-Box': 'other' } })).toBe(false)
  })
  it('cwd added (pin null) or another cwd: refused', () => {
    expect(holds({ ...sPin, cwd: null }, sDef)).toBe(false)
    expect(holds(sPin, { ...sDef, cwd: '/srv/q' })).toBe(false)
    expect(holds(sPin, { ...sDef, cwd: undefined })).toBe(false)
  })
  it('a key outside the closed set: refused (url in stdio, command in http, any unknown key)', () => {
    expect(holds(sPin, { ...sDef, url: 'https://m.test/p' })).toBe(false)
    expect(holds(hPin, { ...hDef, command: '/bin/posta' })).toBe(false)
    expect(holds(sPin, { ...sDef, oauth: { client: 'x' } })).toBe(false)
    expect(holds(hPin, { ...hDef, headersHelper: '/bin/h' })).toBe(false)
    expect(holds({ ...hPin, type: 'sse' }, { ...hDef, type: 'sse', timeout: 5 })).toBe(false)
  })
  it('the reason names keys, never a value', () => {
    const r = mcpPinFromDefinition({ ...sDef, url: 'https://secret.test/abc' })
    expect(r).toEqual({ ok: false, reason: 'nem rogzitheto kulcs: "url"' })
  })

  it('printMcpPin: the pin from the layers, refusing a name defined differently in two layers', () => {
    const a = join(dir, 'pa.json'), b = join(dir, 'pb.json')
    writeFileSync(a, JSON.stringify({ mcpServers: { p: sDef } }))
    writeFileSync(b, JSON.stringify({ mcpServers: {}, projects: { '/x': { mcpServers: { p: sDef } } } }))
    const r = printMcpPin('botond', 'p', [{ path: a, kind: 'project' }, { path: b, kind: 'user' }])
    expect(r).toEqual({ ok: true, pin: { ...sPin, type: 'stdio' } })
    expect(gateValid([{ server: 'p', tool: 'send_email', pin: r.pin }])).toBe(true)
    expect(scaffoldValid([{ server: 'p', tool: 'send_email', pin: r.pin }])).toBe(true)
    writeFileSync(b, JSON.stringify({ mcpServers: { p: { ...sDef, env: { ...ENV, SMTP_HOST: 'x' } } } }))
    expect(printMcpPin('botond', 'p', [{ path: a, kind: 'project' }, { path: b, kind: 'project' }]).ok).toBe(false)
    expect(printMcpPin('../x', 'p', [{ path: a, kind: 'project' }]).ok).toBe(false)
    expect(printMcpPin('botond', 'p__q', [{ path: a, kind: 'project' }]).ok).toBe(false)
    expect(printMcpPin('botond', 'nincs', [{ path: a, kind: 'project' }]).ok).toBe(false)
  })
  it('the --print-mcp-pin command prints no env or header value, and its refusal quotes none either', () => {
    const cfg = join(dir, 'cfgdir')
    mkdirSync(cfg)
    const gate = resolve(__dirname, '../../scripts/email-send-gate.mjs')
    const env = { ...process.env, CLAUDE_CONFIG_DIR: cfg }
    writeFileSync(join(cfg, '.claude.json'), JSON.stringify({ mcpServers: { 'zz-posta': sDef, 'zz-web': hDef, 'zz-bad': { ...sDef, url: 'https://leak.test/titok-123' } } }))
    const out = execFileSync('node', [gate, '--print-mcp-pin', 'zz-mcppin-probe', 'zz-posta'], { env, encoding: 'utf8' })
    expect(JSON.parse(out)).toEqual(sPin)
    expect(out).not.toContain('titok-123')
    expect(out).not.toContain('smtp.example.test')
    const web = execFileSync('node', [gate, '--print-mcp-pin', 'zz-mcppin-probe', 'zz-web'], { env, encoding: 'utf8' })
    expect(JSON.parse(web)).toEqual(hPin)
    expect(web).not.toContain('Bearer abc')
    const bad = spawnSync('node', [gate, '--print-mcp-pin', 'zz-mcppin-probe', 'zz-bad'], { env, encoding: 'utf8' })
    expect(bad.status).toBe(1)
    expect(bad.stdout).toBe('')
    expect(bad.stderr).toMatch(/nem rogzitheto kulcs: "url"/)
    expect(bad.stderr + bad.stdout).not.toMatch(/titok-123|leak\.test|smtp\.example\.test/)
  })
})

// MCPSENDANCHOR1218 (Iris #3616): the grants file is decoded strictly, as the py approval gate reads it. An invalid
// UTF-8 byte anywhere in it gives no grant here either; a lenient read saw the grant while the py gate did not, so the
// letter was anchored without sender_tool.
describe('the grants file is read as strictly as the py approval gate reads it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcpsend-utf8-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const pin = { type: 'stdio', command: '/usr/bin/true', args: [], cwd: null, envSha256: null }
  const json = (note: string) => `{"agents":{"x":{"note":"${note}"}},"mcpSend":{"dani":[{"server":"posta-info","tool":"send_email","pin":${JSON.stringify(pin)}}]}}`
  const file = (name: string, bytes: Buffer) => { const p = join(dir, name); writeFileSync(p, bytes); return p }

  it('a valid file gives the grant (positive control)', () => {
    expect(Object.keys(readAgentSendExceptions(file('ok.json', Buffer.from(json('ok'), 'utf8'))).mcpSend ?? {})).toEqual(['dani'])
  })
  it('an invalid byte in another part of the file gives no grant', () => {
    const [head, tail] = json('@@').split('@@')
    const bytes = Buffer.concat([Buffer.from(head, 'utf8'), Buffer.from([0xff]), Buffer.from(tail, 'utf8')])
    expect(readAgentSendExceptions(file('bad.json', bytes))).toEqual({})
  })
  it('a BOM gives no grant, as Python refuses it', () => {
    expect(readAgentSendExceptions(file('bom.json', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(json('ok'), 'utf8')])))).toEqual({})
  })
})
