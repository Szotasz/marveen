// STASHREBASE1201, the dashboard side: the update button on a dirty AND diverged install. The stash the owner agreed
// to in the first dialog has to ride through the rebase-approval dialog into the run that finally starts. Before the
// fix offerRebaseUpdate ended in runUpdate(false, approval.id): the server answered 'dirty-tree' again and the
// approval id was dropped, so the update could not be started from the dashboard at all.
//
// The two functions are taken VERBATIM from web/app.js and run against a scripted server.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const APP = readFileSync(join(__dirname, '..', '..', 'web', 'app.js'), 'utf-8')

function fn(name: string): string {
  const m = new RegExp(`async function ${name}\\(`).exec(APP)
  if (!m) return ''
  let depth = 0
  for (let j = APP.indexOf('{', m.index); j < APP.length; j++) {
    if (APP[j] === '{') depth++
    else if (APP[j] === '}' && --depth === 0) return APP.slice(m.index, j + 1)
  }
  return ''
}
const OFFER = fn('offerRebaseUpdate')
const RUN = fn('runUpdate')

type Reply = { ok: boolean; status?: number; body: unknown }
const el = () => {
  const e: Record<string, unknown> = { className: '', textContent: '', dataset: {}, children: [] as unknown[] }
  e.append = (...c: unknown[]) => { (e.children as unknown[]).push(...c) }
  e.appendChild = (c: unknown) => { (e.children as unknown[]).push(c); return c }
  return e
}
const button = () => {
  const part = { hidden: false }
  return { disabled: false, hidden: false, querySelector: () => part }
}

/** Runs the real handlers; `answers` are the owner's replies to the dialogs in order, `replies` the server's. */
function load(answers: boolean[], replies: Reply[]) {
  const dialogs: string[] = []
  const calls: Array<{ url: string; body?: unknown }> = []
  const toasts: string[] = []
  let polled = 0
  const queue = [...replies]
  const asked = [...answers]
  const run = new Function(
    'confirmDialog', 't', 'fetch', 'showToast', 'document', 'pollUpdateOutcome',
    `${OFFER}\n${RUN}\nreturn runUpdate`,
  )(
    async (o: { title: string }) => { dialogs.push(o.title); return asked.shift() ?? false },
    (key: string) => key,
    async (url: string, init: { body?: string } = {}) => {
      calls.push(init.body === undefined ? { url } : { url, body: JSON.parse(init.body) })
      const r = queue.shift() ?? { ok: true, body: {} }
      return { ok: r.ok, status: r.status ?? (r.ok ? 200 : 409), json: async () => r.body }
    },
    (m: string) => { toasts.push(m) },
    { getElementById: () => button(), createElement: () => el() },
    async () => { polled++ },
  ) as (autoStash?: boolean, rebaseApproval?: string) => Promise<void>
  return { run, dialogs, calls, toasts, polled: () => polled }
}

const DIRTY: Reply = { ok: false, body: { reason: 'dirty-tree', error: 'Working tree has uncommitted changes' } }
const DIVERGED: Reply = { ok: false, body: { reason: 'local-commits', error: 'ahead and behind', rebasePlan: '/api/updates/rebase-plan' } }
const PLAN: Reply = {
  ok: true,
  body: { diverged: true, hash: 'a'.repeat(64), ahead: 2, behind: 3, target: 'b'.repeat(40), targetSource: 'ls-remote', willFail: null,
    commits: [{ sha: 'c'.repeat(40), subject: 'local one' }, { sha: 'd'.repeat(40), subject: 'local two' }] },
}
const ID = '11111111-2222-3333-4444-555555555555'
const APPROVED: Reply = { ok: true, status: 201, body: { id: ID, hash: 'a'.repeat(64), windowS: 1800 } }
const STARTED: Reply = { ok: true, body: { ok: true } }

describe('the update button on a dirty AND diverged install (STASHREBASE1201)', () => {
  it('both handlers were found in web/app.js', () => {
    expect(OFFER).not.toBe('')
    expect(RUN).not.toBe('')
  })

  it('stash agreed, then the plan approved: ONE flow, and the run starts with autoStash AND the approval', async () => {
    const s = load([true, true], [DIRTY, DIVERGED, PLAN, APPROVED, STARTED])
    await s.run(false)
    expect(s.dialogs).toEqual(['updates.confirm.stash_title', 'updates.rebase.title'])
    expect(s.calls).toEqual([
      { url: '/api/updates/apply', body: { autoStash: false } },
      { url: '/api/updates/apply', body: { autoStash: true } },
      { url: '/api/updates/rebase-plan' },
      { url: '/api/updates/rebase-approve', body: { hash: 'a'.repeat(64) } },
      { url: '/api/updates/apply', body: { autoStash: true, rebaseApproval: ID } },
    ])
    expect(s.polled()).toBe(1)
    expect(s.toasts).toEqual(['updates.toast.applying'])
  })

  it('a "no" at the stash stops there; a "no" at the plan stops there, nothing is approved or started', async () => {
    const noStash = load([false], [DIRTY])
    await noStash.run(false)
    expect(noStash.calls).toEqual([{ url: '/api/updates/apply', body: { autoStash: false } }])
    const noPlan = load([true, false], [DIRTY, DIVERGED, PLAN])
    await noPlan.run(false)
    expect(noPlan.calls.map((c) => c.url)).toEqual(['/api/updates/apply', '/api/updates/apply', '/api/updates/rebase-plan'])
    expect(noPlan.polled()).toBe(0)
  })

  it('a clean diverged install is unchanged: the approved run goes without autoStash', async () => {
    const s = load([true], [DIVERGED, PLAN, APPROVED, STARTED])
    await s.run(false)
    expect(s.dialogs).toEqual(['updates.rebase.title'])
    expect(s.calls[s.calls.length - 1]).toEqual({ url: '/api/updates/apply', body: { autoStash: false, rebaseApproval: ID } })
    expect(s.polled()).toBe(1)
  })

  it('the tree turned dirty after the approval: the stash is asked, and the SAME approval goes with the retry', async () => {
    const s = load([true, true], [DIVERGED, PLAN, APPROVED, DIRTY, STARTED])
    await s.run(false)
    expect(s.dialogs).toEqual(['updates.rebase.title', 'updates.confirm.stash_title'])
    expect(s.calls.slice(-2)).toEqual([
      { url: '/api/updates/apply', body: { autoStash: false, rebaseApproval: ID } },
      { url: '/api/updates/apply', body: { autoStash: true, rebaseApproval: ID } },
    ])
    expect(s.polled()).toBe(1)
  })

  it('no loop: a refusal that comes back with the approval already in hand ends in the "not started" toast', async () => {
    const s = load([true, true], [DIRTY, DIVERGED, PLAN, APPROVED, DIVERGED])
    await s.run(false)
    expect(s.calls.filter((c) => c.url === '/api/updates/rebase-plan')).toHaveLength(1)
    expect(s.toasts).toEqual(['updates.toast.not_started'])
    expect(s.polled()).toBe(0)
  })
})
