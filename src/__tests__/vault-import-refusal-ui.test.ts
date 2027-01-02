// VAULTIMPORTHIBA1224: a refused POST /api/vault/import used to close the dialog without a word, so it looked done.
// The real code runs here, cut out of web/app.js, with the browser parts passed in.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')

// The block that starts at `start` (a function or an IIFE), up to its matching closing brace.
function block(start: string): string {
  const i = APP.indexOf(start)
  if (i < 0) return ''
  let depth = 0
  for (let j = APP.indexOf('{', i); j < APP.length; j++) {
    if (APP[j] === '{') depth++
    else if (APP[j] === '}' && --depth === 0) return APP.slice(i, j + 1)
  }
  return ''
}

const SCAN = block(';(function wireVaultScan() {')
const HELPERS = [block('async function readActionReply('), block('function ownerSessionText('), block('function refusalReason(')]
const tr = (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key)
const FINDING = { serverName: 'srv', envVar: 'KEY', mcpFilePath: '/x/mcp-config', alreadyInVault: false }

async function clickImport(answer: { status: number; body: unknown }) {
  const listeners: Record<string, () => Promise<void>> = {}
  const button = (id: string) => ({ disabled: false, textContent: 'import', addEventListener: (_t: string, f: () => Promise<void>) => { listeners[id] = f } })
  const row = {
    querySelector: (s: string) => s.startsWith('input')
      ? { checked: true, getAttribute: () => JSON.stringify(['srv', 'KEY']) }
      : { value: 'typed-id' },
  }
  const importBtn = button('import')
  const els: Record<string, unknown> = {
    vaultScanBtn: button('scan'), vaultScanOverlay: button('overlay'), vaultScanImportBtn: importBtn,
    vaultScanResults: { querySelectorAll: () => [row] },
  }
  const toasts: unknown[][] = []
  const done: string[] = []
  const sent: unknown[] = []
  new Function('document', 'fetch', 't', 'showToast', 'closeModal', 'loadVaultPage', 'loadVault', 'openCreateLoginSettings', `${HELPERS.join('\n')}\n${SCAN})()`)(
    { getElementById: (id: string) => els[id] ?? null },
    async (url: string, init?: { body: string }) => {
      if (url === '/api/vault/scan') return { json: async () => ({ findings: [FINDING] }) }
      sent.push([url, JSON.parse(init!.body).imports.map((i: { vaultId: string }) => i.vaultId)])
      return { ok: answer.status < 400, status: answer.status, json: async () => { if (answer.body === undefined) throw new Error('no JSON'); return answer.body } }
    },
    tr, (...a: unknown[]) => { toasts.push(a) },
    () => { done.push('closed') }, () => { done.push('page') }, () => { done.push('vault') }, () => { done.push('create-login') },
  )
  await listeners.import()
  expect(sent).toEqual([['/api/vault/import', ['typed-id']]])
  expect([importBtn.disabled, importBtn.textContent]).toEqual([false, 'vault.scan.import_btn'])
  return { toasts, done }
}

describe('the Vault import dialog', () => {
  it('the parts were found in app.js', () => {
    for (const part of [SCAN, ...HELPERS]) expect(part).not.toBe('')
  })

  it('a refused import shows why and stays open', async () => {
    const no = (msg: string) => [`common.not_done ${JSON.stringify({ msg })}`, 'error']
    for (const [status, body, toast] of [
      [400, { error: 'vaultId required for every import' }, no('vaultId required for every import')],
      [403, { error: 'A web login password is managed by /api/vault/web-logins' }, no('A web login password is managed by /api/vault/web-logins')],
      [403, { error: 'English text', code: 'owner_session_required' }, no('common.owner_session_required')],
      [500, undefined, no('HTTP 500')],
    ] as const) {
      expect(await clickImport({ status, body }), String(status)).toEqual({ toasts: [toast], done: [] })
    }
  })

  it('a done and a partly done import close the dialog and reload, as before', async () => {
    const imported = ['vault.scan.imported {"imported":1,"bound":1}', 'success']
    expect(await clickImport({ status: 200, body: { imported: 1, bound: 1, errors: [] } })).toEqual({ toasts: [imported], done: ['closed', 'page', 'vault'] })
    expect(await clickImport({ status: 200, body: { imported: 1, bound: 1, errors: ['a', 'b'] } })).toEqual({
      toasts: [imported, ['vault.toast.errors {"list":"a, b"}', 'error']], done: ['closed', 'page', 'vault'],
    })
  })
})
