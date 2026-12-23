// GSCHEDCHGKIND1223: a scheduled-task change proposal on the owner's Gromzo app. Filed for real (the task file, the
// stored spec, the approval), posted to a fake mxd that applies mxd's own row limit, decided by the real watcher and
// applied by the real consumer. Approved in the app: one write, once. Rejected, tampered with, or the task edited in the
// meantime: no write. Too big for the card on an install with Gromzo: refused at the filing, nothing stored. Without
// Gromzo the filing is as before, and the dashboard still approves it. The Slack side is in
// approvals-gromzo-no-slack.test.ts, the Telegram bot's post in schedule-change-approval.test.ts.
// SANDBOX: HOME is a temp dir (SCHEDULED_TASKS_DIR follows it), the DB is in memory, mxd is a fake call.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const h = vi.hoisted(() => ({ alerts: [] as string[], applied: 0 }))

vi.mock('../web/schedule-registry.js', async (orig) => ({
  ...(await orig<typeof import('../web/schedule-registry.js')>()),
  filterRegisteredTasks: <T,>(tasks: T[]) => tasks,
  backfillScheduledTaskRegistryOnce: () => ({ ran: false, registered: [] }),
  verifyScheduledTask: () => ({ ok: true }),
  describeVerdict: () => '',
}))
// Counts the writes of the approved change.
vi.mock('../web/routes/schedules.js', async (orig) => {
  const real = await orig<typeof import('../web/routes/schedules.js')>()
  return { ...real, applyScheduleUpdate: (...a: Parameters<typeof real.applyScheduleUpdate>) => { h.applied++; return real.applyScheduleUpdate(...a) } }
})
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), CHANNEL_PROVIDER: 'telegram', TELEGRAM_BOT_TOKEN: '' }))
vi.mock('../notify.js', async (orig) => ({
  ...(await orig<typeof import('../notify.js')>()),
  sendOwnerSlackDm: async () => ({ attempted: false }),
  sendOwnerMessage: async () => ({ sent: true }),
}))
vi.mock('../settings-store.js', async (orig) => ({ ...(await orig<typeof import('../settings-store.js')>()), getEffectiveSettingValue: () => '' }))
vi.mock('../db.js', async (orig) => {
  const real = await orig<typeof import('../db.js')>()
  return { ...real, createAgentMessage: (_f: string, _t: string, text: string) => { h.alerts.push(text); return 0 as never } }
})

const tmpHome = mkdtempSync(join(tmpdir(), 'sched-gromzo-home-'))
const realHome = process.env.HOME
process.env.HOME = tmpHome
afterAll(() => { process.env.HOME = realHome; rmSync(tmpHome, { recursive: true, force: true }) })

const db = await import('../db.js')
const io = await import('../web/scheduled-tasks-io.js')
const { tryHandleApprovals, gromzoInstallDeps, _setEmailSendTelegramPosterForTest } = await import('../web/routes/approvals.js')
const { fileScheduleChange, registerScheduleChangeConsumer, scheduleChangeOutcome, verifiedScheduleChangeText } = await import('../web/schedule-change-approval.js')
const { postApprovalToGromzo, gromzoDecisionTick } = await import('../web/agent-create-gromzo.js')
const { formatExpiry } = await import('../web/approval-texts.js')
type Deps = import('../web/agent-create-gromzo.js').GromzoDecisionDeps
type Req = import('../web/mxd-dash.js').MxdDashRequest
registerScheduleChangeConsumer()

const TASK = 'nightly-check'
const MXD_HASH = 'd'.repeat(64)
const LIMIT = 32 * 1024
/** mxd decisions.rs post_with_expiry: every field's key and value bytes, then the options' (an approval row's two). */
const mxdBytes = (fields: Record<string, string>) => Object.entries(fields).reduce((s, [k, v]) => s + Buffer.byteLength(k) + Buffer.byteLength(v), 0) + 'approve'.length + 'reject'.length

/** A fake mxd: takes a row up to mxd's limit, answers it with [choice] once set, and spends it once. */
function mxd() {
  const s = { calls: [] as Req[], alerts: [] as string[], choice: null as string | null, spent: false }
  const deps: Deps = {
    alert: (t) => { s.alerts.push(t) },
    call: async (r) => {
      s.calls.push(r)
      if (r.verb === 'decision_post') return mxdBytes(r.fields as Record<string, string>) > LIMIT ? { ok: false, error: 'too_large' } : { ok: true, id: r.id, hash: MXD_HASH }
      if (r.verb === 'decision_get' && String(r.id).startsWith('probe-')) return { ok: false, error: 'unknown_id' }
      if (r.verb === 'decision_get') return s.choice ? { ok: true, state: 'answered', choice: s.choice, note: '', hash: MXD_HASH, consumed: s.spent } : { ok: true, state: 'open', hash: MXD_HASH }
      if (r.verb === 'decision_consume') { const ok = !s.spent; s.spent = true; return ok ? { ok: true } : { ok: false, error: 'consumed' } }
      return { ok: false, error: 'unexpected' }
    },
  }
  const verbs = (v: string) => s.calls.filter((c) => c.verb === v)
  return { s, deps, verbs, card: () => verbs('decision_post')[0]?.fields as Record<string, string> }
}
type Mxd = ReturnType<typeof mxd>

const task = () => io.readScheduledTask(TASK)!
const CHANGES = { schedule: '15 3 * * *' }
/** Files on an install with Gromzo ([source] null: without), and waits for the card's outcome. */
async function file(m: Mxd, changes: Record<string, unknown> = CHANGES, source: string | null = 'main_env', lang: 'hu' | 'en' = 'hu') {
  const r = fileScheduleChange({ task: TASK, changes }, 'samu', lang, source, (a, l) => postApprovalToGromzo(a, l, m.deps))
  return { status: r.status, body: r.body, outcome: await r.gromzoPost, id: String(r.body.approvalId) }
}
async function call(method: string, path: string, body: unknown, auth: Record<string, unknown>) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
  req.headers = { 'x-agent-id': 'samu' }
  const out = { status: 200, body: null as any }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) { try { out.body = JSON.parse(c) } catch { out.body = c } } } }
  await tryHandleApprovals({ req, res, path, method, url: new URL(`http://127.0.0.1:3420${path}`), auth } as any)
  return out
}
const SUB = { kind: 'token', agent: 'samu', tokenAgent: 'samu' }
const OWNER = { kind: 'session', user: 'owner' }

const realSource = gromzoInstallDeps.gromzoSource
beforeEach(() => {
  db.initDatabase(':memory:')
  h.alerts.length = 0
  h.applied = 0
  rmSync(join(io.SCHEDULED_TASKS_DIR, TASK), { recursive: true, force: true })
  io.writeScheduledTask(TASK, { description: 'd', prompt: 'check things', schedule: '0 3 * * *', agent: 'samu', enabled: true, type: 'task' })
})
afterEach(() => { gromzoInstallDeps.gromzoSource = realSource; vi.useRealTimers() })

describe('the card', () => {
  for (const [lang, title, deadline] of [
    ['hu', 'Ütemezett feladat módosítása', (t: number) => `Döntési határidő: ${formatExpiry(t, 'hu')}. Utána a kérés lejár, és a jóváhagyás már nem lép érvénybe.`],
    ['en', 'Change a scheduled task', (t: number) => `Decide by: ${formatExpiry(t, 'en')}. After that the request expires, and an approval no longer takes effect.`],
  ] as const) {
    it(`${lang}: kind schedule_change, the title, the whole stored text and the deadline, bound to the spec's hash`, async () => {
      const m = mxd()
      const r = await file(m, CHANGES, 'main_env', lang)
      expect([r.status, r.outcome]).toEqual([201, 'posted'])
      const a = db.getApproval(r.id)!
      expect(m.verbs('decision_post')).toHaveLength(1)
      expect(m.verbs('decision_post')[0]).toMatchObject({ id: r.id, row: 'approval', kind: 'schedule_change' })
      expect(m.card()).toEqual({ title, body: `${a.action_description}\n\n${deadline(a.timeout_at!)}`, spec_hash: a.content_hash })
      expect(m.card().body).toContain('(schedule): "0 3 * * *" -> "15 3 * * *"')
    })
  }

  it('a stored spec or a text that no longer matches the hash: no card', async () => {
    for (const sql of [
      "UPDATE schedule_change_specs SET spec_json = replace(spec_json, '15 3', '16 3') WHERE approval_id = ?",
      "UPDATE approvals SET action_description = action_description || ' x' WHERE id = ?",
    ]) {
      const r = await file(mxd())
      db.getDb().prepare(sql).run(r.id)
      const m = mxd()
      expect(await postApprovalToGromzo(db.getApproval(r.id)!, 'hu', m.deps), sql).toBe('not_verifiable')
      expect(m.verbs('decision_post')).toEqual([])
    }
  })

  it('a post that rejects or throws is the outcome error; the proposal stays filed', async () => {
    for (const post of [() => Promise.reject(new Error('down')), () => { throw new Error('down') }]) {
      const r = fileScheduleChange({ task: TASK, changes: CHANGES }, 'samu', 'hu', 'main_env', post)
      expect(r.status).toBe(201)
      await expect(r.gromzoPost).resolves.toBe('error')
      expect(db.getApproval(String(r.body.approvalId))!.status).toBe('pending')
    }
  })
})

describe('the owner decides in the app', () => {
  it('approved: exactly the proposed field written, once; further watcher rounds write nothing', async () => {
    const m = mxd()
    const r = await file(m)
    m.s.choice = 'approve'
    expect((await gromzoDecisionTick(m.deps)).map((o) => o.outcome)).toEqual(['approved'])
    expect([task().schedule, task().prompt, task().agent]).toEqual(['15 3 * * *', 'check things', 'samu'])
    expect(m.verbs('decision_consume')).toEqual([{ verb: 'decision_consume', kind: 'schedule_change', hash: MXD_HASH, gate: 'schedule_change' }])
    const a = db.getApproval(r.id)!
    expect([a.status, a.consumed_by, scheduleChangeOutcome(r.id)]).toEqual(['approved', 'schedule_change', 'applied'])
    await gromzoDecisionTick(m.deps)
    await gromzoDecisionTick(m.deps)
    expect(h.applied).toBe(1)
    expect(m.verbs('decision_consume')).toHaveLength(1)
    expect(m.s.alerts).toEqual([])
  })

  it('rejected: nothing written, nothing spent', async () => {
    const m = mxd()
    const r = await file(m)
    m.s.choice = 'reject'
    await gromzoDecisionTick(m.deps)
    expect(db.getApproval(r.id)!.status).toBe('rejected')
    expect([h.applied, task().schedule]).toEqual([0, '0 3 * * *'])
    expect(m.verbs('decision_consume')).toEqual([])
  })

  it('the task edited after the proposal, then approved: refused, the edit kept, the main agent told', async () => {
    const m = mxd()
    const r = await file(m)
    io.writeScheduledTask(TASK, { prompt: 'edited by hand' })
    m.s.choice = 'approve'
    await gromzoDecisionTick(m.deps)
    expect(scheduleChangeOutcome(r.id)).toBe('refused:task_changed_since_proposal')
    expect([h.applied, task().prompt, task().schedule]).toEqual([0, 'edited by hand', '0 3 * * *'])
    expect(h.alerts.join('\n')).toContain('task_changed_since_proposal')
  })

  it('approved on the dashboard first (not Gromzo-only), then on its card: one write', async () => {
    const m = mxd()
    const r = await file(m)
    const p = await call('PATCH', `/api/approvals/${r.id}`, { status: 'approved', resolved_by: 'dashboard', content_hash: r.body.contentHash }, OWNER)
    expect(p.status).toBe(200)
    expect([h.applied, task().schedule]).toEqual([1, '15 3 * * *'])
    m.s.choice = 'approve'
    await gromzoDecisionTick(m.deps)
    expect(h.applied).toBe(1)
    expect(m.verbs('decision_consume')).toEqual([])
  })
})

describe('the size of the card (mxd refuses a row over 32 KiB; the text is never cut)', () => {
  // the clock stands still, so the deadline's length is the same in every filing
  const freeze = () => { vi.useFakeTimers({ toFake: ['Date'] }) }

  it('the largest proposal that is filed is the largest one mxd takes; one byte more is refused, nothing stored', async () => {
    freeze()
    const probe = mxd()
    await file(probe, { prompt: 'x' })
    const room = LIMIT - mxdBytes(probe.card())
    const m = mxd()
    const fits = await file(m, { prompt: 'x'.repeat(1 + room) })
    expect([fits.status, fits.outcome, mxdBytes(m.card())]).toEqual([201, 'posted', LIMIT])
    const before = db.listApprovals({ limit: 10 }).length
    const over = mxd()
    const r = await file(over, { prompt: 'x'.repeat(2 + room) })
    expect(r.status).toBe(400)
    expect([r.body.size, r.body.limit]).toEqual([LIMIT + 1, LIMIT])
    expect(String(r.body.error)).toContain(`${LIMIT + 1} bytes`)
    expect(String(r.body.error)).toContain(`${LIMIT} byte limit`)
    expect(over.s.calls).toEqual([])
    expect(db.listApprovals({ limit: 10 })).toHaveLength(before)
    expect(db.getDb().prepare('SELECT count(*) AS c FROM schedule_change_specs').get()).toEqual({ c: before })
  })

  it('bytes count, not characters: 17 000 accented letters are over', async () => {
    expect((await file(mxd(), { prompt: 'ő'.repeat(17_000) })).status).toBe(400)
  })

  it('the stored value counts too: a short change of a long prompt is over', async () => {
    io.writeScheduledTask(TASK, { prompt: 'x'.repeat(LIMIT) })
    expect((await file(mxd(), { prompt: 'short' })).status).toBe(400)
    expect((await file(mxd(), CHANGES)).status).toBe(201)
  })

  it('without Gromzo a big proposal is filed as before', async () => {
    const r = await file(mxd(), { prompt: 'x'.repeat(LIMIT) }, null)
    expect(r.status).toBe(201)
    expect(verifiedScheduleChangeText(db.getApproval(r.id)!)).toContain('x'.repeat(LIMIT))
  })
})

describe('the route', () => {
  const propose = (changes: Record<string, unknown>) => call('POST', '/api/schedule-proposals', { task: TASK, changes }, SUB)

  it('asks whether this install has Gromzo: with it a too big proposal is refused, without it filed', async () => {
    gromzoInstallDeps.gromzoSource = () => 'main_env'
    const r = await propose({ prompt: 'x'.repeat(LIMIT) })
    expect([r.status, r.body.limit]).toEqual([400, LIMIT])
    expect(db.listApprovals({ limit: 10 })).toHaveLength(0)
    gromzoInstallDeps.gromzoSource = () => null
    expect((await propose({ prompt: 'x'.repeat(LIMIT) })).status).toBe(201)
  })

  it('the Telegram approval bot still gets the proposal, once, on an install with Gromzo too', async () => {
    const posted: string[] = []
    _setEmailSendTelegramPosterForTest(async (a) => { posted.push(a.id); return verifiedScheduleChangeText(a) })
    try {
      for (const source of ['main_env', null]) {
        posted.length = 0
        gromzoInstallDeps.gromzoSource = () => source
        const r = await propose(CHANGES)
        expect(posted, String(source)).toEqual([r.body.approvalId])
      }
    } finally { _setEmailSendTelegramPosterForTest(null) }
  })
})
