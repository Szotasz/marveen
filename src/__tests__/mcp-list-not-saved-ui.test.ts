// PERUSERMCPREAD1224: an MCP list that was not saved is never shown as done. The real handlers run here, cut out of
// web/app.js, with the browser parts passed in.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')

/** The code from `start` up to the brace that closes its first block; '' when it is not in app.js. */
function block(start: string): string {
  const i = APP.indexOf(start)
  if (i < 0) return ''
  let depth = 0
  for (let j = i + start.length - 1; j < APP.length; j++) {
    if (APP[j] === '{') depth++
    else if (APP[j] === '}' && --depth === 0) return APP.slice(i, j + 1)
  }
  return ''
}
const HELPERS = ['async function readActionReply(res) {', 'function ownerSessionText(body) {', 'function refusalReason(res, body) {', 'function toastNotSynced(body) {'].map(block)
const ACTIONS: Record<string, { code: string; end: string }> = {
  editor: { code: block("document.getElementById('saveMcpJsonBtn').addEventListener('click', async () => {"), end: ')' },
  remove: { code: block("document.getElementById('connectorDeleteBtn').onclick = async () => {"), end: '' },
  assign: { code: block("document.getElementById('connectorAssignBtn').onclick = async () => {"), end: '' },
  create: { code: block("document.getElementById('saveConnectorBtn').addEventListener('click', async () => {"), end: ')' },
  addKey: { code: block(';(function wireVaultPage() {'), end: ')()' },
  addKeySmall: { code: block(';(function wireVault() {'), end: ')()' },
  bind: { code: block(';(function wireVaultBind() {'), end: ')()' },
}
const BUTTON: Record<string, string> = {
  editor: 'saveMcpJsonBtn', remove: 'connectorDeleteBtn', assign: 'connectorAssignBtn', create: 'saveConnectorBtn', addKey: 'vaultPageAddBtn', addKeySmall: 'vaultAddBtn', bind: 'vaultBindSaveBtn',
}
const tr = (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key)
type Answer = { status: number; body?: unknown }

/** Clicks the action's button. `answers` by "METHOD url"; everything else is a plain 200. */
async function click(action: string, answers: Record<string, Answer>) {
  const els: Record<string, any> = {}
  const el = (id: string): any => (els[id] ??= {
    value: id === 'connectorType' ? 'stdio' : 'typed', textContent: '', className: '', hidden: true, disabled: false,
    addEventListener(type: string, f: () => unknown) { if (type === 'click') this.onclick = f },
    querySelector: () => ({ hidden: false }), focus() {}, appendChild() {},
  })
  const toasts: unknown[][] = []
  const done: string[] = []
  const note = (what: string) => () => { done.push(what) }
  const names = ['document', 'fetch', 't', 'showToast', 'closeModal', 'openModal', 'loadConnectors', 'loadVault', 'loadVaultPage', 'markFieldSaved', 'confirmDialog', 'currentAgent', 'connector', 'connectorDetailOverlay', 'connectorModalOverlay', 'setTimeout', 'openCreateLoginSettings']
  const { code, end } = ACTIONS[action]
  new Function(...names, `${HELPERS.join('\n')}\n${code}${end}`)(
    { getElementById: el, querySelectorAll: (s: string) => (s.includes('input') ? [{ value: 'svc' }] : []), createElement: () => ({}) },
    async (url: string, init?: { method?: string }) => {
      const a = answers[`${init?.method ?? 'GET'} ${url}`] ?? { status: 200, body: { ok: true } }
      return { ok: a.status < 400, status: a.status, json: async () => { if (a.body === undefined) throw new Error('no JSON'); return a.body } }
    },
    tr, (...a: unknown[]) => { toasts.push(a) }, note('closed'), note('opened'), note('connectors'), note('vault'), note('page'), note('field saved'),
    async () => true, { name: 'svc' }, { name: 'srv' }, {}, {}, () => {}, note('create-login'),
  )
  await els[BUTTON[action]].onclick()
  return { toasts, done, status: Object.values(els).filter((e) => e.className).map((e) => [e.className, e.textContent]) }
}
const REFUSED: Answer = { status: 409, body: { error: 'agent svc was left as it is' } }
const refused = ['common.not_done {"msg":"agent svc was left as it is"}', 'error']
const BEHIND: Answer = { status: 200, body: { ok: true, synced: 0, errors: ['a', 'b'] } }
const behind = ['vault.toast.errors {"list":"a, b"}', 'error']

describe('an MCP list that was not saved', () => {
  it('the parts were found in app.js', () => {
    for (const part of [...HELPERS, ...Object.values(ACTIONS).map((a) => a.code)]) expect(part).not.toBe('')
  })
  it.each([
    ['editor', 'PUT /api/agents/svc', 'agents.mcp_json_saved', ['field saved']],
    ['remove', 'DELETE /api/connectors/srv', 'connectors.toast.deleted', ['closed', 'connectors']],
    ['assign', 'POST /api/connectors/srv/assign', 'connectors.toast.assignment_updated', ['closed', 'connectors']],
  ])('%s: a refusal says why and closes nothing; a success as before', async (action, request, text, after) => {
    expect(await click(action, { [request]: REFUSED })).toMatchObject({ toasts: [refused], done: [] })
    expect(await click(action, { [request]: { status: 500 } })).toMatchObject({ toasts: [['common.not_done {"msg":"HTTP 500"}', 'error']], done: [] })
    expect(await click(action, {})).toMatchObject({ toasts: [[text, 'success']], done: after })
  })
  it('a new connector that an agent did not get: it is there, and the refusal is said after it', async () => {
    const created = ['connectors.toast.created', 'success']
    expect((await click('create', { 'POST /api/connectors/typed/assign': REFUSED })).toasts)
      .toEqual([created, ['connectors.toast.assignment_error: agent svc was left as it is', 'error']])
    expect((await click('create', {})).toasts).toEqual([created])
  })
  it.each([['addKey'], ['addKeySmall']])('%s: a saved key that did not reach every list says so', async (action) => {
    expect((await click(action, { 'POST /api/vault': BEHIND })).toasts).toEqual([behind])
    expect((await click(action, {})).toasts.filter((t) => t[1] === 'error')).toEqual([])
  })
  it('a binding that did not reach every list is no success, and the dialog stays', async () => {
    const r = await click('bind', { 'POST /api/vault/bindings': BEHIND })
    expect(r.status).toEqual([['vault-bind-status error', behind[0]]])
    expect((await click('bind', { 'POST /api/vault/bindings': { status: 200, body: { ok: true, synced: 1 } } })).status)
      .toEqual([['vault-bind-status success', 'vault.bind.done {"n":1}']])
  })
  it('adding, changing and removing a web login read it too', () => {
    expect(APP.match(/if \(!toastNotSynced\(data\)\) showToast\(t\((?:isEdit \? 'vault\.weblogin\.toast\.updated' : )?'vault\.weblogin\.toast\.(?:added|deleted)'\), 'success'\)/g)).toHaveLength(2)
  })
  it('changing or deleting a key reads the same field in all three places', () => {
    expect(APP.match(/if \(!toastNotSynced\(saved\)\) showToast\(t\(newVal \? 'vault\.toast\.updated_synced'/g)).toHaveLength(1)
    expect(APP.match(/if \(!reply\.ok\) \{ showToast\(t\('vault\.toast\.delete_error'\), 'error'\); return \}\n\s+toastNotSynced\(reply\.body\)/g)).toHaveLength(2)
  })
})
