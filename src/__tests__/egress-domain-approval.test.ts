// EGRESSDOMAINAPPROVE1206: an agent asks for egress domains, the owner approves with the approval bot's button (or on
// the dashboard with the owner's session), and the server writes both egress lists the way the owner's script did.
// Negative controls: the requester (or any agent) cannot approve or consume it, a wrong domain is never filed, an
// expired or already used approval writes nothing, and the allowlist baseline stays loud for every change but the
// approved write itself. SANDBOX: STORE_DIR is a temp dir, the DB is in memory, the Bot API is a fake call, the
// owner's channel and the agent queue are recorders.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync } = require('node:fs') as typeof import('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('node:os') as typeof import('node:os')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join: j } = require('node:path') as typeof import('node:path')
  return { store: mkdtempSync(j(tmpdir(), 'egress-domain-store-')), alerts: [] as Array<{ to: string; text: string }>, ownerTexts: [] as string[], posted: [] as string[] }
})

vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), STORE_DIR: h.store, OWNER_NAME: 'Gyuri', CHANNEL_PROVIDER: 'telegram', TELEGRAM_BOT_TOKEN: '' }))
vi.mock('../notify.js', async (orig) => ({
  ...(await orig<typeof import('../notify.js')>()),
  sendOwnerSlackDm: async () => ({ attempted: false }),
  sendOwnerMessage: async (text: string) => { h.ownerTexts.push(text); return { sent: true } },
}))
vi.mock('../settings-store.js', async (orig) => ({ ...(await orig<typeof import('../settings-store.js')>()), getEffectiveSettingValue: () => '' }))
vi.mock('../db.js', async (orig) => {
  const real = await orig<typeof import('../db.js')>()
  return { ...real, createAgentMessage: (_f: string, to: string, text: string) => { h.alerts.push({ to, text }); return 0 as never } }
})

afterAll(() => { rmSync(h.store, { recursive: true, force: true }) })

const db = await import('../db.js')
const { tryHandleApprovals, _setEgressDomainTelegramPosterForTest } = await import('../web/routes/approvals.js')
const { agentScopeDenial } = await import('../web/auth-gate.js')
const { isOwnerOnlyCategory } = await import('../web/approver-access.js')
const { checkEgressAllowlistBaseline, HISTORY_DIRNAME } = await import('../web/egress-allowlist-baseline.js')
const egress = await import('../web/egress-domain-approval.js')
const bot = await import('../web/approval-telegram-bot.js')
egress.registerEgressDomainConsumer()

const ALLOW = join(h.store, 'egress-allowlist.json')
const VENDOR = join(h.store, 'egress-vendor-hosts.json')
const HISTORY = join(h.store, HISTORY_DIRNAME)
const SUB = { kind: 'token', agent: 'samu', tokenAgent: 'samu' }
const OWNER_SESSION = { kind: 'session', user: 'owner' }
const REASON = 'A minta-bolt.hu árlistáját kell olvasnom a 1234-es jegyhez'
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf-8')) as Record<string, unknown>
const alarms = () => h.alerts.filter((a) => a.text.startsWith('[EGRESS-ALLOWLIST]'))

async function call(method: string, path: string, body: unknown, auth: Record<string, unknown> = SUB, agentHeader = 'samu') {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
  req.headers = { 'x-agent-id': agentHeader }
  const out = { status: 200, body: null as any }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) { try { out.body = JSON.parse(c) } catch { out.body = c } } } }
  await tryHandleApprovals({ req, res, path, method, url: new URL(`http://127.0.0.1:3420${path}`), auth } as any)
  return out
}
const file = (domains: unknown = ['example.org', 'api.example.net'], reason: unknown = REASON) => call('POST', '/api/egress-domain-requests', { domains, reason })
const approve = (id: string, hash: unknown, auth: Record<string, unknown> = OWNER_SESSION) => call('PATCH', `/api/approvals/${id}`, { status: 'approved', resolved_by: 'dashboard', content_hash: hash }, auth)

// The Bot API fake (approval-telegram-bot.test.ts): the owner's private chat with the approval bot.
const OWNER_TG = '1268077055'
const BOT = 7000001
const TOKEN = '7000001:APPROVAL-bot-token-not-real'
function fakeBot() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  let next = 700
  const deps: import('../web/approval-telegram-bot.js').TelegramApprovalDeps = {
    setting: (k) => ({ APPROVAL_TELEGRAM_BOT: 'on', APPROVAL_TELEGRAM_OWNER_ID: OWNER_TG } as Record<string, string>)[k] ?? '',
    token: () => TOKEN,
    mainToken: () => '6000001:MAIN-bot-token-not-real',
    agentTokens: () => [],
    alert: () => {},
    api: async (_t, method, params) => {
      calls.push({ method, params })
      if (method === 'getMe') return { id: BOT, is_bot: true }
      if (method === 'sendMessage') return { message_id: next++, chat: { id: Number(params.chat_id), type: 'private' }, from: { id: BOT, is_bot: true }, text: String(params.text), reply_markup: params.reply_markup }
      return true
    },
  }
  return { deps, calls }
}
let updateId = 5000
async function postToBot(approvalId: string) {
  const f = fakeBot()
  expect(await bot.postApprovalToTelegramBot(db.getApproval(approvalId)!, 'hu', f.deps)).toBe('posted')
  const send = f.calls.filter((c) => c.method === 'sendMessage').at(-1)!
  const kb = (send.params.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard[0]!
  const post = db.getApprovalTelegramPost(approvalId)!
  const click = (data: string, fromId = Number(OWNER_TG)) => bot.handleTelegramUpdate({
    update_id: updateId++,
    callback_query: {
      id: `cq-${updateId}`, from: { id: fromId, is_bot: false }, data,
      message: { message_id: post.message_id, date: Math.floor(Date.now() / 1000), text: String(send.params.text), chat: { id: Number(OWNER_TG), type: 'private' }, from: { id: BOT }, reply_markup: send.params.reply_markup },
    },
  }, { token: TOKEN, owner: OWNER_TG, botId: String(BOT), deps: f.deps })
  const answers = () => f.calls.filter((c) => c.method === 'answerCallbackQuery').map((c) => String(c.params.text ?? ''))
  return { text: String(send.params.text), approveData: kb[0]!.callback_data, rejectData: kb[1]!.callback_data, click, answers }
}

const INITIAL_ALLOW = { domains: ['already.hu'], _note: 'kézzel', quarantine_reader_posture: 'denylist' }
const INITIAL_VENDOR = { hosts: ['api.elevenlabs.io'], domains: ['already.hu'] }

beforeEach(() => {
  db.initDatabase(':memory:')
  h.alerts.length = 0
  h.ownerTexts.length = 0
  h.posted.length = 0
  _setEgressDomainTelegramPosterForTest(async (a) => { h.posted.push(a.id) })
  rmSync(h.store, { recursive: true, force: true })
  mkdirSync(h.store, { recursive: true })
  writeFileSync(ALLOW, `${JSON.stringify(INITIAL_ALLOW, null, 2)}\n`, { mode: 0o600 })
  writeFileSync(VENDOR, `${JSON.stringify(INITIAL_VENDOR, null, 2)}\n`)
  // The dashboard's boot check: the baseline exists before any request.
  checkEgressAllowlistBaseline(h.store, () => {})
})

describe('1. filing: an agent asks for one or more domains with a reason; nothing is written yet', () => {
  it('the gate lets a sub-agent token file the request', () => {
    expect(agentScopeDenial(SUB as any, '/api/egress-domain-requests', 'POST', 'marveen')).toBeNull()
  })

  it('201: a pending, hash-bound egress_domain approval of the stored canonical request; the owner is asked; the lists are unchanged', async () => {
    const before = [readFileSync(ALLOW, 'utf-8'), readFileSync(VENDOR, 'utf-8')]
    const r = await file(['example.org', 'api.example.net', 'example.org'])
    expect(r.status).toBe(201)
    const a = db.getApproval(r.body.approvalId)!
    expect([a.status, a.category, a.agent_id, a.content_hash]).toEqual(['pending', 'egress_domain', 'samu', r.body.contentHash])
    const row = db.getDb().prepare('SELECT * FROM egress_domain_specs WHERE approval_id = ?').get(a.id) as Record<string, string>
    expect(sha(row.spec_json!)).toBe(a.content_hash)
    expect(JSON.parse(row.spec_json!)).toEqual({ domains: ['api.example.net', 'example.org'], reason: REASON, requested_by: 'samu' })
    expect(a.action_description).toContain('- api.example.net\n- example.org')
    expect(a.action_description).toContain(`Indok (a kérő szavai): ${REASON}`)
    expect(a.timeout_at! - Math.floor(Date.now() / 1000)).toBeGreaterThan(23 * 3600)
    await new Promise((res) => setTimeout(res, 20))
    expect(h.posted).toEqual([a.id])
    expect([readFileSync(ALLOW, 'utf-8'), readFileSync(VENDOR, 'utf-8')]).toEqual(before)
  })

  it('a ~20-domain pre-approved list (Marveen 6080) is one request; a host under a shared-hosting suffix is fine', async () => {
    const list = ['github.com', 'githubusercontent.com', 'pypi.org', 'pythonhosted.org', 'npmjs.com', 'npmjs.org', 'developer.mozilla.org',
      'w3.org', 'stackoverflow.com', 'wikipedia.org', 'google.com', 'anthropic.com', 'cloudflare.com', 'ksh.hu', 'nav.gov.hu',
      'europa.eu', 'python.org', 'nodejs.org', 'mdn.dev', 'example.github.io']
    const r = await file(list)
    expect(r.status, JSON.stringify(r.body)).toBe(400) // githubusercontent.com is a shared-hosting suffix: ask the exact host
    const fixed = list.map((d) => (d === 'githubusercontent.com' ? 'raw.githubusercontent.com' : d))
    const ok = await file(fixed)
    expect(ok.status, JSON.stringify(ok.body)).toBe(201)
    expect(ok.body.domains).toHaveLength(20)
    const p = await postToBot(ok.body.approvalId)
    expect(p.text.length).toBeLessThan(bot.TELEGRAM_TEXT_LIMIT)
  })

  it('409 when every domain is already open in both lists', async () => {
    const r = await file(['already.hu'])
    expect(r.status).toBe(409)
    expect(db.listApprovals({ limit: 10 })).toHaveLength(0)
  })
})

describe('5. a wrong domain or reason is never filed (400, no approval row)', () => {
  const bad: Array<[string, unknown]> = [
    ['wildcard', ['*.example.org']],
    ['bare TLD', ['com']],
    ['IPv4', ['192.168.1.10']],
    ['IPv6', ['[::1]']],
    ['public-suffix-like', ['co.uk']],
    ['com.au', ['com.au']],
    ['uppercase', ['Example.org']],
    ['scheme', ['https://example.org']],
    ['path', ['example.org/x']],
    ['port', ['example.org:8080']],
    ['user', ['me@example.org']],
    ['trailing dot', ['example.org.']],
    ['space', [' example.org']],
    ['numeric TLD', ['example.123']],
    ['empty string', ['']],
    ['not a string', [42]],
    ['empty list', []],
    ['not a list', 'example.org'],
    ['twenty-six domains', Array.from({ length: 26 }, (_, i) => `d${i}.example.org`)],
    ['shared-hosting suffix', ['github.io']],
    ['shared-hosting suffix among good ones', ['example.org', 'workers.dev']],
  ]
  for (const [what, domains] of bad) {
    it(`domains: ${what}`, async () => {
      const r = await file(domains)
      expect(r.status).toBe(400)
      expect(db.listApprovals({ limit: 10 })).toHaveLength(0)
    })
  }
  for (const [what, reason] of [['missing', undefined], ['empty', '  '], ['two lines', 'a\nb'], ['too long', 'x'.repeat(301)], ['line separator', 'a b'], ['right-to-left override', 'a\u202eb'], ['zero-width space', 'a\u200bb']] as Array<[string, unknown]>) {
    it(`reason: ${what}`, async () => {
      const body = reason === undefined ? { domains: ['example.org'] } : { domains: ['example.org'], reason }
      expect((await call('POST', '/api/egress-domain-requests', body)).status).toBe(400)
      expect(db.listApprovals({ limit: 10 })).toHaveLength(0)
    })
  }
})

describe('2. Telegram: the approval bot posts the domains and the reason verbatim, with two buttons', () => {
  it('the post is the stored request: every domain, the reason word for word, the requester, the check code, Approve / Reject', async () => {
    const r = await file()
    const p = await postToBot(r.body.approvalId)
    expect(p.text).toContain('Jóváhagyás kell: kimenő domain engedélyezése')
    expect(p.text).toContain('- api.example.net\n- example.org')
    expect(p.text).toContain(`Indok (a kérő szavai): ${REASON}`)
    expect(p.text).toContain('Kérő ügynök: samu')
    expect(p.text).toContain(`Ellenőrző kód: ${String(r.body.contentHash).slice(0, 8)}`)
    expect(p.approveData).toMatch(/^a:[0-9a-f]{32}$/)
    expect(p.rejectData).toMatch(/^r:[0-9a-f]{32}$/)
  })

  it('a request whose stored spec no longer hashes to the approval is not posted', async () => {
    const r = await file()
    db.getDb().prepare("UPDATE egress_domain_specs SET spec_json = replace(spec_json, 'example.org', 'evil.org') WHERE approval_id = ?").run(r.body.approvalId)
    const f = fakeBot()
    expect(await bot.postApprovalToTelegramBot(db.getApproval(r.body.approvalId)!, 'hu', f.deps)).toBe('not_verifiable')
  })
})

describe('3. the owner approves: the server writes both lists as the owner\'s script did, and the baseline raises no alarm', () => {
  it('the owner\'s button: both lists get the domains and the dated note; other keys and the file mode stay; the main agent and the requester are told', async () => {
    const r = await file()
    const p = await postToBot(r.body.approvalId)
    expect(await p.click(p.approveData)).toBe('approved')
    expect(p.answers().at(-1)).toBe('Jóváhagyva. A domainek felkerültek mindkét listára (WebFetch és Bash-curl).')
    expect(egress.egressDomainOutcome(r.body.approvalId)).toBe('applied')
    const allow = readJson(ALLOW); const vendor = readJson(VENDOR)
    expect(allow.domains).toEqual(['already.hu', 'api.example.net', 'example.org'])
    expect(vendor.domains).toEqual(['already.hu', 'api.example.net', 'example.org'])
    expect(vendor.hosts).toEqual(['api.elevenlabs.io'])
    expect([allow._note, allow.quarantine_reader_posture]).toEqual(['kézzel', 'denylist'])
    for (const list of [allow, vendor]) {
      const keys = Object.keys(list).filter((k) => k.startsWith('_approved_')).sort()
      expect(keys).toHaveLength(2)
      expect(keys[0]).toMatch(/^_approved_\d{4}_\d{2}_\d{2}_api_example_net$/)
      expect(keys[1]).toMatch(/^_approved_\d{4}_\d{2}_\d{2}_example_org$/)
      for (const k of keys) expect(list[k]).toMatch(new RegExp(`^Gyuri \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}, Telegram-jóváhagyás: ${REASON}$`))
    }
    // the script's layout: two-space JSON, one trailing newline; the 0600 mode kept
    expect(readFileSync(ALLOW, 'utf-8')).toBe(`${JSON.stringify(allow, null, 2)}\n`)
    const { statSync } = await import('node:fs')
    expect(statSync(ALLOW).mode & 0o777).toBe(0o600)
    expect(alarms()).toEqual([])
    expect(h.alerts.filter((a) => a.text.startsWith('[egress_domain jóváhagyva]')).map((a) => a.to).sort()).toEqual(['marveen', 'samu'])
    // the watcher's next poll sees nothing new; the history holds the approved bytes as the last entry
    expect(checkEgressAllowlistBaseline(h.store, (t) => h.alerts.push({ to: 'marveen', text: t })).recorded).toBe(false)
    const names = readdirSync(HISTORY).filter((n) => n.endsWith('.json')).sort()
    expect(sha(readFileSync(join(HISTORY, names.at(-1)!)))).toBe(sha(readFileSync(ALLOW)))
    expect(alarms()).toEqual([])
  })

  it('the dashboard with the owner\'s session and the hash shown: written, the note says dashboard', async () => {
    const r = await file(['example.org'])
    const d = await approve(r.body.approvalId, r.body.contentHash)
    expect(d.status).toBe(200)
    const allow = readJson(ALLOW)
    expect(allow.domains).toContain('example.org')
    const key = Object.keys(allow).find((k) => k.endsWith('_example_org'))!
    expect(String(allow[key])).toContain(', dashboard-jóváhagyás: ')
    expect(alarms()).toEqual([])
  })

  it('a missing allowlist is created with the domains; an unreadable one is left alone and the approval reports it', async () => {
    rmSync(ALLOW)
    const r = await file(['example.org'])
    expect((await approve(r.body.approvalId, r.body.contentHash)).status).toBe(200)
    expect(readJson(ALLOW).domains).toEqual(['example.org'])
    writeFileSync(ALLOW, '{ not json')
    const r2 = await file(['other.org'])
    const d = await approve(r2.body.approvalId, r2.body.contentHash)
    expect(d.status).toBe(500)
    expect(d.body.outcome).toBe('failed:allowlist_unreadable')
    expect(readFileSync(ALLOW, 'utf-8')).toBe('{ not json')
    expect(readJson(VENDOR).domains).not.toContain('other.org')
  })
})

describe('3b. the baseline stays loud for every change but the approved write itself', () => {
  it('a change nobody recorded before the approval is alarmed first, never laundered into the approved write', async () => {
    const r = await file(['example.org'])
    const tampered = { ...readJson(ALLOW), domains: ['already.hu', 'evil.example'] }
    writeFileSync(ALLOW, `${JSON.stringify(tampered, null, 2)}\n`)
    expect((await approve(r.body.approvalId, r.body.contentHash)).status).toBe(200)
    expect(alarms()).toHaveLength(1)
    // the alarm names the stray change alone; the approved write itself is not alarmed
    expect(alarms()[0]!.text).toContain('domains +evil.example')
    expect(alarms()[0]!.text).not.toContain('+example.org')
    expect(readJson(ALLOW).domains).toEqual(['already.hu', 'evil.example', 'example.org'])
    // and the stray bytes are a history entry of their own, before the approved one
    const names = readdirSync(HISTORY).filter((n) => n.endsWith('.json')).sort()
    expect(names).toHaveLength(3)
  })

  it('a change after the approved write alarms as before', async () => {
    const r = await file(['example.org'])
    await approve(r.body.approvalId, r.body.contentHash)
    writeFileSync(ALLOW, `${JSON.stringify({ ...readJson(ALLOW), domains: ['evil.example'] }, null, 2)}\n`)
    const res = checkEgressAllowlistBaseline(h.store, (t) => h.alerts.push({ to: 'marveen', text: t }), new Date(), egress.approvedAllowlistChange)
    expect(res.approved).toBeNull()
    expect(res.report).toContain('CHANGED')
    expect(alarms()).toHaveLength(1)
  })

  /** A spec row as it stands between the consumer's sha stamp and the baseline's check: the pair is on it, unused. */
  function openPair(id: string, before: string, after: string): void {
    db.getDb().prepare('UPDATE egress_domain_specs SET allowlist_before_sha = ?, allowlist_after_sha = ?, allowlist_used_at = NULL, consumed_at = 1 WHERE approval_id = ?').run(before, after, id)
  }
  const check = () => checkEgressAllowlistBaseline(h.store, (t) => h.alerts.push({ to: 'marveen', text: t }), new Date(), egress.approvedAllowlistChange)

  it('only the exact recorded transition counts, and it counts once', async () => {
    const r = await file(['example.org'])
    await approve(r.body.approvalId, r.body.contentHash)
    const row = db.getDb().prepare('SELECT allowlist_before_sha b, allowlist_after_sha a, allowlist_used_at used FROM egress_domain_specs WHERE approval_id = ?').get(r.body.approvalId) as { b: string; a: string; used: number | null }
    expect(row.a).toBe(sha(readFileSync(ALLOW)))
    expect(row.used).not.toBeNull()
    // the approved write itself used the pair up
    expect(egress.approvedAllowlistChange(row.b, row.a)).toBeNull()
    openPair(r.body.approvalId, row.b, row.a)
    expect(egress.approvedAllowlistChange('0'.repeat(64), row.a)).toBeNull()
    expect(egress.approvedAllowlistChange(row.b, '0'.repeat(64))).toBeNull()
    // a wrong pair uses nothing up; the right one matches once
    expect(egress.approvedAllowlistChange(row.b, row.a)?.approvalId).toBe(r.body.approvalId)
    expect(egress.approvedAllowlistChange(row.b, row.a)).toBeNull()
  })

  it('the same approved transition a second time alarms: restored to the old bytes, then written again', async () => {
    const before = readFileSync(ALLOW)
    const r = await file(['example.org'])
    await approve(r.body.approvalId, r.body.contentHash)
    const after = readFileSync(ALLOW)
    expect(alarms()).toHaveLength(0)
    writeFileSync(ALLOW, before)
    expect(check().report).toContain('CHANGED')
    writeFileSync(ALLOW, after)
    const again = check()
    expect(again).toMatchObject({ previous: sha(before), sha: sha(after), recorded: true, approved: null })
    expect(again.report).toContain('domains +example.org')
    expect(alarms()).toHaveLength(2)
  })

  it('the pair is used up before the history entry is written: a check cut short in between alarms, it does not stay quiet', async () => {
    const r = await file(['example.org'])
    const before = readFileSync(ALLOW)
    const after = Buffer.from(`${JSON.stringify({ ...readJson(ALLOW), domains: ['already.hu', 'example.org'] }, null, 2)}\n`)
    openPair(r.body.approvalId, sha(before), sha(after))
    writeFileSync(ALLOW, after)
    const entries = readdirSync(HISTORY).length
    let seen = -1
    checkEgressAllowlistBaseline(h.store, () => {}, new Date(), (p, c) => { seen = readdirSync(HISTORY).length; return egress.approvedAllowlistChange(p, c) })
    expect(seen).toBe(entries)
  })

  it('a write that fails leaves no usable pair: the same bytes written later by anyone else alarm', async () => {
    const r = await file(['example.org'])
    chmodSync(h.store, 0o500) // the lists stay readable, the atomic write cannot create its temp file
    let status = 0
    try { status = (await approve(r.body.approvalId, r.body.contentHash)).status } finally { chmodSync(h.store, 0o700) }
    expect(status).toBe(500)
    expect(egress.egressDomainOutcome(r.body.approvalId)).toMatch(/^failed:exception/)
    const row = db.getDb().prepare('SELECT allowlist_before_sha b, allowlist_after_sha a FROM egress_domain_specs WHERE approval_id = ?').get(r.body.approvalId) as { b: string; a: string }
    expect(row.b).toBe(sha(readFileSync(ALLOW)))
    expect(egress.approvedAllowlistChange(row.b, row.a)).toBeNull()
  })

  it('a restart between the stamp and the write leaves no usable pair either', async () => {
    const r = await file(['example.org'])
    const after = `${JSON.stringify({ ...readJson(ALLOW), domains: ['already.hu', 'example.org'] }, null, 2)}\n`
    openPair(r.body.approvalId, sha(readFileSync(ALLOW)), sha(after))
    expect(egress.sweepEgressDomainOnStart()).toEqual({ consumed: 0, interrupted: 1 })
    writeFileSync(ALLOW, after)
    expect(check().report).toContain('domains +example.org')
  })

  it('a restart after the write but before the baseline saw it: the approved change is recorded without an alarm', async () => {
    const r = await file(['example.org'])
    const before = readFileSync(ALLOW)
    const after = `${JSON.stringify({ ...readJson(ALLOW), domains: ['already.hu', 'example.org'] }, null, 2)}\n`
    openPair(r.body.approvalId, sha(before), sha(after))
    writeFileSync(ALLOW, after)
    expect(egress.sweepEgressDomainOnStart()).toEqual({ consumed: 0, interrupted: 1 })
    expect(alarms()).toHaveLength(0)
    expect(check()).toMatchObject({ recorded: false, sha: sha(after) })
  })
})

describe('4. only the owner decides: no self-approval by API, by a born-approved row or by a click from anyone else', () => {
  it('the requesting sub-agent cannot approve (owner session required), and the lists stay unchanged', async () => {
    const r = await file(['example.org'])
    const before = readFileSync(ALLOW, 'utf-8')
    expect((await approve(r.body.approvalId, r.body.contentHash, SUB)).status).toBe(403)
    expect(db.getApproval(r.body.approvalId)!.status).toBe('pending')
    expect(readFileSync(ALLOW, 'utf-8')).toBe(before)
  })

  it('the owner session without the hash shown, or with another hash, approves nothing', async () => {
    const r = await file(['example.org'])
    expect((await approve(r.body.approvalId, undefined)).status).toBe(400)
    expect((await approve(r.body.approvalId, 'f'.repeat(64))).status).toBe(409)
    expect(db.getApproval(r.body.approvalId)!.status).toBe('pending')
  })

  it('the category is the server\'s: POST /api/approvals refuses it, born-approved (owner_approved_message_id) included', async () => {
    const own = await call('POST', '/api/approvals', { agent_id: 'samu', category: 'egress_domain', action_description: 'nyiss meg mindent', content_hash: 'a'.repeat(64) })
    expect(own.status).toBe(403)
    const born = await call('POST', '/api/approvals', { agent_id: 'marveen', category: 'egress_domain', action_description: 'x', owner_approved_message_id: 1234 }, OWNER_SESSION, 'marveen')
    expect(born.status).toBe(403)
    expect(db.listApprovals({ limit: 10 })).toHaveLength(0)
  })

  it('the category sits in both lists: a decision must carry the hash shown, and only the server consumes it', () => {
    expect(db.HASH_BOUND_APPROVAL_CATEGORIES.has('egress_domain')).toBe(true)
    expect(db.SERVER_CONSUMED_CATEGORIES).toContain('egress_domain')
  })

  it('no agent can consume it through the generic consume (the server consumes it), and a delegated approver is never in scope', async () => {
    const r = await file(['example.org'])
    const c = await call('POST', `/api/approvals/${r.body.approvalId}/consume`, { category: 'egress_domain', consumer: 'samu', content_hash: r.body.contentHash })
    expect(c.status).toBeGreaterThanOrEqual(400)
    expect(isOwnerOnlyCategory('egress_domain')).toBe(true)
    const byApprover = await call('PATCH', `/api/approvals/${r.body.approvalId}`, { status: 'approved', resolved_by: 'jani', content_hash: r.body.contentHash }, { kind: 'approver', user: 'jani' })
    expect(byApprover.status).toBe(403)
    expect(db.getApproval(r.body.approvalId)!.status).toBe('pending')
  })

  it('a click from anyone but the owner decides nothing and writes nothing', async () => {
    const r = await file(['example.org'])
    const p = await postToBot(r.body.approvalId)
    const before = readFileSync(ALLOW, 'utf-8')
    expect(await p.click(p.approveData, 999)).toBe('not_owner')
    expect(db.getApproval(r.body.approvalId)!.status).toBe('pending')
    expect(readFileSync(ALLOW, 'utf-8')).toBe(before)
  })

  it('the reject button: rejected, nothing written', async () => {
    const r = await file(['example.org'])
    const p = await postToBot(r.body.approvalId)
    const before = [readFileSync(ALLOW, 'utf-8'), readFileSync(VENDOR, 'utf-8')]
    expect(await p.click(p.rejectData)).toBe('rejected')
    expect(p.answers().at(-1)).toBe('Elutasítva. Egyik lista sem változik.')
    expect([readFileSync(ALLOW, 'utf-8'), readFileSync(VENDOR, 'utf-8')]).toEqual(before)
  })
})

describe('5. one use, and it expires', () => {
  it('an expired request: the button and the dashboard approve nothing, nothing is written', async () => {
    const r = await file(['example.org'])
    const p = await postToBot(r.body.approvalId)
    db.getDb().prepare('UPDATE approvals SET timeout_at = ? WHERE id = ?').run(Math.floor(Date.now() / 1000) - 1, r.body.approvalId)
    const before = readFileSync(ALLOW, 'utf-8')
    expect(await p.click(p.approveData)).toBe('approved:expired')
    expect((await approve(r.body.approvalId, r.body.contentHash)).status).toBe(409)
    expect(db.getApproval(r.body.approvalId)!.status).toBe('pending')
    expect(readFileSync(ALLOW, 'utf-8')).toBe(before)
  })

  it('one approval writes once: a second click, a second consume and a re-run of the consumer change nothing', async () => {
    const r = await file(['example.org'])
    const p = await postToBot(r.body.approvalId)
    expect(await p.click(p.approveData)).toBe('approved')
    const after = readFileSync(ALLOW, 'utf-8')
    expect(await p.click(p.approveData)).toBe('post_already_used')
    expect(egress.consumeEgressDomainStep(r.body.approvalId)).toEqual({ go: false, reason: 'consume_refused:already_consumed' })
    egress.consumeEgressDomain(db.getApproval(r.body.approvalId)!)
    expect(readFileSync(ALLOW, 'utf-8')).toBe(after)
    expect(egress.egressDomainOutcome(r.body.approvalId)).toBe('applied')
  })

  it('a stored request changed after the approval is refused by the consumer, nothing is written', async () => {
    const r = await file(['example.org'])
    // decided without the decision core (no consumer ran), then the spec row is swapped
    db.getDb().prepare("UPDATE approvals SET status = 'approved', resolved_at = ?, resolved_by = 'dashboard_owner' WHERE id = ?").run(Math.floor(Date.now() / 1000), r.body.approvalId)
    db.getDb().prepare("UPDATE egress_domain_specs SET spec_json = replace(spec_json, 'example.org', 'evil.org') WHERE approval_id = ?").run(r.body.approvalId)
    const before = readFileSync(ALLOW, 'utf-8')
    egress.consumeEgressDomain(db.getApproval(r.body.approvalId)!)
    expect(readFileSync(ALLOW, 'utf-8')).toBe(before)
    expect(h.alerts.some((a) => a.text.includes('nem futott le'))).toBe(true)
  })

  it('the start-up sweep applies an approval decided while the consumer could not run, once', async () => {
    const r = await file(['example.org'])
    db.getDb().prepare("UPDATE approvals SET status = 'approved', resolved_at = ?, resolved_by = 'telegram_button:1:2' WHERE id = ?").run(Math.floor(Date.now() / 1000), r.body.approvalId)
    expect(egress.sweepEgressDomainOnStart()).toEqual({ consumed: 1, interrupted: 0 })
    expect(readJson(ALLOW).domains).toContain('example.org')
    expect(egress.sweepEgressDomainOnStart()).toEqual({ consumed: 0, interrupted: 0 })
  })
})

describe('the domain rule itself', () => {
  it('accepts ordinary and deep domains, refuses the rest', () => {
    for (const ok of ['example.org', 'api.example.net', 'xn--bcsi-5qa.hu', 'a-b.co.uk', 'dentalsalon.hu']) expect([ok, egress.egressDomainProblem(ok)]).toEqual([ok, null])
    for (const no of ['*.x.org', 'org', '10.0.0.1', 'co.uk', 'org.hu', 'EXAMPLE.org', 'ex ample.org', 'example.org.', '-a.org']) expect(egress.egressDomainProblem(no)).not.toBeNull()
    for (const suffix of ['github.io', 'workers.dev', 'vercel.app', 's3.amazonaws.com', 'blob.core.windows.net', 'ngrok-free.app']) {
      expect(egress.egressDomainProblem(suffix)).toMatch(/shared-hosting suffix/)
      expect(egress.egressDomainProblem(`me.${suffix}`)).toBeNull()
    }
    // a real site whose subdomains are tenants is the owner's call, not refused
    for (const site of ['medium.com', 'wordpress.com', 'substack.com']) expect(egress.egressDomainProblem(site)).toBeNull()
  })
})
