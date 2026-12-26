// CODEXAGENTUX1214 (owner 2026-12-14, Samu 98324): a Codex agent's editor. (1) The settings that a Codex agent's start
// never reads are not offered for it, and a Claude agent's view is unchanged; (2) after the create, the page goes to
// the Codex login; (3) the engine start refusals are said in the page's language. The functions are evaluated OUT OF
// the shipped web/app.js against minimal element stubs, as codex-login-ui.test.ts does.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { codexLoginMissingError } from '../web/agent-engine.js'
import { CODEX_WEB_SEARCH_MACOS_ONLY } from '../web/codex-cli.js'
import { engineBoundaryPendingError } from '../web/agent-engine-boundary.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const APP = readFileSync(join(__dirname, '../../web/app.js'), 'utf-8')
const HTML = readFileSync(join(__dirname, '../../web/index.html'), 'utf-8')
const HU = readFileSync(join(__dirname, '../../web/lang/hu.js'), 'utf-8')
const EN = readFileSync(join(__dirname, '../../web/lang/en.js'), 'utf-8')
const PROCESS = readFileSync(join(__dirname, '../web/agent-process.ts'), 'utf-8')
const ROUTES = readFileSync(join(__dirname, '../web/routes/agents.ts'), 'utf-8')

function fnSource(signature: string): string {
  const at = APP.indexOf(signature)
  if (at < 0) throw new Error(`${signature} not found in web/app.js`)
  return APP.slice(at, APP.indexOf('\n}\n', at) + 2)
}

type El = { hidden: boolean, disabled: boolean, textContent: string, readOnlyAttr: boolean, setAttribute: (k: string) => void, removeAttribute: (k: string) => void }
const el = (): El => {
  const e: El = { hidden: false, disabled: false, textContent: '', readOnlyAttr: false, setAttribute: () => { e.readOnlyAttr = true }, removeAttribute: () => { e.readOnlyAttr = false } }
  return e
}

// The Claude-only sections a Codex agent's start never reads (the card's list, comment 43019).
const CLAUDE_ONLY = ['editAgentModelGroup', 'autoRestartGroup', 'contextGuardGroup', 'idleFlushGroup', 'memoryIsolationGroup',
  'codeModeGroup', 'authModeGroup', 'claudePlanGroup', 'agentProviderAuthNote']
// Read by a Codex agent too, or not decided from the source: they stay.
const STAYS = ['securityProfileGroup', 'editAgentCodexGroup']

function applyReadonly(agent: Record<string, unknown> | null, readOnly: boolean): Record<string, El> {
  const els: Record<string, El> = {}
  const document = {
    getElementById: (id: string) => (els[id] ??= el()),
    querySelector: () => el(),
  }
  const fn = new Function('document', 't', 'currentAgent', 'loadMainAuthPanel',
    `${fnSource('function applyMarveenReadonlyMode(readOnly) {')}; return applyMarveenReadonlyMode`)(document, (k: string) => k, agent, () => {})
  for (const id of [...CLAUDE_ONLY, ...STAYS]) document.getElementById(id)
  fn(readOnly)
  return els
}

describe('a Codex agent\'s settings tab', () => {
  it('hides the sections its start never reads', () => {
    const els = applyReadonly({ name: 'kodi', role: 'member', engine: 'codex' }, false)
    for (const id of CLAUDE_ONLY) expect(els[id].hidden, id).toBe(true)
    expect(els.securityProfileGroup.hidden).toBe(false)
  })

  it('leaves a Claude agent\'s view as it was', () => {
    const els = applyReadonly({ name: 'samu', role: 'member', engine: 'claude' }, false)
    for (const id of CLAUDE_ONLY.filter(id => id !== 'agentProviderAuthNote')) expect(els[id].hidden, id).toBe(false)
    expect(els.agentProviderAuthNote.hidden).toBe(true)
    expect(els.securityProfileGroup.hidden).toBe(false)
    // on a custom provider, as before: the auth mode and the plan go, the note shows
    const provider = applyReadonly({ name: 'samu', role: 'member', engine: 'claude', customProvider: 'router' }, false)
    expect(provider.authModeGroup.hidden).toBe(true)
    expect(provider.claudePlanGroup.hidden).toBe(true)
    expect(provider.agentProviderAuthNote.hidden).toBe(false)
    expect(provider.editAgentModelGroup.hidden).toBe(false)
  })

  it('leaves the main agent\'s read-only view as it was', () => {
    const els = applyReadonly({ name: 'marveen', role: 'main' }, true)
    for (const id of ['editAgentModelGroup', 'autoRestartGroup', 'contextGuardGroup', 'idleFlushGroup']) expect(els[id].hidden, id).toBe(false)
    for (const id of ['memoryIsolationGroup', 'codeModeGroup', 'authModeGroup', 'claudePlanGroup', 'securityProfileGroup']) expect(els[id].hidden, id).toBe(true)
  })

  // The context-guard section's div was never closed (#902): every section after it sat inside it, so hiding it took
  // the security profile and the CLAUDE.md / SOUL.md / .mcp.json editors with it (measured in the browser).
  it('every section is a direct child of the Settings tab', () => {
    const start = HTML.indexOf('<div class="tab-panel" id="tabSettings" hidden>')
    const end = HTML.indexOf('<!-- Tab: Channel -->', start)
    let depth = 0
    const sections: Array<[string, number]> = []
    for (const line of HTML.slice(start, end).split('\n')) {
      const id = line.match(/^ {10}<div class="form-group"(?: id="([^"]+)")?/)
      if (id) sections.push([id[1] ?? '(no id)', depth])
      depth += (line.match(/<div\b/g) ?? []).length - (line.match(/<\/div>/g) ?? []).length
    }
    expect(depth).toBe(0)
    for (const id of [...CLAUDE_ONLY, ...STAYS]) expect(sections.find(([s]) => s === id), id).toEqual([id, 1])
    expect(sections.filter(([, d]) => d !== 1)).toEqual([])
    expect(sections.length).toBeGreaterThanOrEqual(17)
  })

  it('names every hidden section in the page, the model one by its own id', () => {
    for (const id of CLAUDE_ONLY) expect(HTML, id).toContain(`id="${id}"`)
    // The provider/account row (kanban 22b87620) now sits before the model label inside the same group.
    expect(HTML).toMatch(/<div class="form-group" id="editAgentModelGroup">[\s\S]*?<label for="editAgentModel"/)
  })
})

describe('after a Codex agent\'s create', () => {
  it('the page opens the Codex login on the Settings tab, a Claude agent stays on the Overview', () => {
    const create = fnSource("document.getElementById('wizardCreateBtn').addEventListener('click', async () => {")
    expect(create).toContain("if (currentAgent.engine === 'codex') showCodexLoginStep()")
    expect(create).not.toContain('switchAgentTab(')
    const calls: string[] = []
    const document = {
      getElementById: (id: string) => ({
        scrollIntoView: (o: unknown) => calls.push(`scroll ${id} ${JSON.stringify(o)}`),
        focus: (o: unknown) => calls.push(`focus ${id} ${JSON.stringify(o)}`),
      }),
    }
    const switchAgentTab = (tab: string) => calls.push(`tab ${tab}`)
    new Function('document', 'switchAgentTab', `${fnSource('function showCodexLoginStep() {')}; return showCodexLoginStep`)(document, switchAgentTab)()
    expect(calls).toEqual(['tab settings', 'scroll codexLoginBox {"block":"center"}', 'focus codexLoginDeviceBtn {"preventScroll":true}'])
  })

  it('the login box says it is the next step while there is no login', () => {
    const ids = ['codexLoginState', 'codexLoginDevice', 'codexLoginCancelBtn', 'codexLoginLogoutBtn', 'codexLoginLogoutHint', 'codexLoginUrl', 'codexLoginCode', 'codexLoginNext']
    const els: Record<string, El & { href: string }> = Object.fromEntries(ids.map(id => [id, { ...el(), href: '' }]))
    const href = APP.match(/function safeHref\(raw, \{ relative = false \} = \{\}\) \{[\s\S]*?\n\}/)
    const run = new Function('document', 't', `${href![0]}; ${fnSource('function renderCodexLogin(st) {')}; return renderCodexLogin`)({ getElementById: (id: string) => els[id] }, (k: string) => k)
    run({ loggedIn: false, device: null })
    expect(els.codexLoginNext.hidden).toBe(false)
    run({ loggedIn: true, device: null })
    expect(els.codexLoginNext.hidden).toBe(true)
    run({ loggedIn: false, device: { status: 'pending', url: 'https://a.test/x', code: 'ABCD-12345' } })
    expect(els.codexLoginNext.hidden).toBe(true)
    run(null)
    expect(els.codexLoginNext.hidden).toBe(true)
    // hidden by the attribute, with no inline display that would beat it
    expect(HTML).toMatch(/<div class="info-box" id="codexLoginNext" role="note" hidden data-i18n="agents\.codexLogin\.next_step">/)
  })
})

describe('the engine start refusals in the page\'s language', () => {
  const map = new Function('t', `${fnSource('function engineStartErrorText(serverText) {')}; return engineStartErrorText`)((k: string) => `[${k}]`)

  it('maps the server\'s own sentences, without the Codex home\'s path', () => {
    expect(map(codexLoginMissingError('/Users/x/agents/kodi/.codex'))).toBe('[agents.engineStart.login_missing]')
    expect(map(engineBoundaryPendingError(['codexSandbox']))).toBe('[agents.engineStart.boundary_pending]')
    expect(map(engineBoundaryPendingError(['codexSandbox', 'codexConfigDir'] as never))).toBe('[agents.engineStart.boundary_pending]')
    expect(map(`${CODEX_WEB_SEARCH_MACOS_ONLY} Turn it off.`)).toBe('[agents.engineStart.web_search_macos_only]')
    const channel = "'Codex agents cannot own channel bindings'"
    expect(PROCESS).toContain(`return { ok: false, error: ${channel} }`)
    expect(ROUTES).toContain(`json(res, { error: ${channel} }, 400)`)
    expect(map('Codex agents cannot own channel bindings')).toBe('[agents.engineStart.no_channel]')
  })

  it('shows any other text as it came, and nothing for none', () => {
    expect(map('Agent is already running')).toBe('Agent is already running')
    expect(map(undefined)).toBe('')
  })

  it('goes through every place a start refusal reaches the owner', () => {
    expect(APP).toContain("throw new Error(engineStartErrorText(err.error) || t('agents.toast.start_failed'))")
    expect(APP).toContain("throw new Error(engineStartErrorText(err.error) || t('channel.toast.connect_error'))")
    expect(APP).toContain("reason: ownerSessionText(r.body) || engineStartErrorText(r.body.error) || r.body.message")
    expect(APP).toContain(": engineStartErrorText(notStarted) }), { kind: 'warn', duration: 12000 })")
  })

  it('has its words in both languages, with no path and no "gazda" / "owner" in them', () => {
    for (const key of ['agents.engineStart.login_missing', 'agents.engineStart.no_channel', 'agents.engineStart.boundary_pending', 'agents.engineStart.web_search_macos_only', 'agents.codexLogin.next_step']) {
      for (const [lang, src] of [['hu', HU], ['en', EN]] as const) {
        const line = src.split('\n').find(l => l.includes(`'${key}':`))
        expect(line, `${lang} ${key}`).toBeDefined()
        expect(line!.slice(line!.indexOf("':") + 2), `${lang} ${key}`).not.toMatch(/auth\.json|\/Users|\.codex/)
        // Marveen's copy round (Samu 98472): the text speaks to the user, so it never names the owner
        expect(line!.slice(line!.indexOf("':") + 2), `${lang} ${key}`).not.toMatch(lang === 'hu' ? /gazda/i : /owner/i)
      }
    }
    expect(HU).toContain("'agents.engineStart.login_missing': 'A Codex-ügynök még nincs belépve, ezért nem indult el.")
  })
})
