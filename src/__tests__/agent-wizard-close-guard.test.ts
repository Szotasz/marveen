// The new-agent wizard, two gaps (WIZCLOSEGEN1216):
//   1. Next with no name or no description only moved the focus: nothing said why the wizard did not go on.
//   2. While the agent was being created (step 2), a backdrop click, the close button or Escape closed the wizard
//      without a question: the close guard asks only about filled text fields, and step 2 has none. The create went on
//      on the server, so the agent appeared later, stopped (it starts only at Create), the list did not show it, and
//      nothing said so. Opening the wizard again meanwhile let the old create write into the new wizard's state.
// Now step 2's close asks; a yes lets the create finish on its own, leaving the wizard alone, and a toast reports the
// agent while the list loads again. A close after the agent exists (its review, or Back to step 1) reports it too.
// The shipped wizard code runs here against fakes.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
const HU = readFileSync(new URL('../../web/lang/hu.js', import.meta.url), 'utf-8')
const EN = readFileSync(new URL('../../web/lang/en.js', import.meta.url), 'utf-8')

// A top-level function declaration, up to its closing brace at column 0.
function fn(name: string): string {
  const at = (s: string) => APP.indexOf(s)
  const i = at(`\nfunction ${name}(`) >= 0 ? at(`\nfunction ${name}(`) : at(`\nasync function ${name}(`)
  if (i < 0) return ''
  return APP.slice(i + 1, APP.indexOf('\n}\n', i) + 2)
}
// The Next button's listener, as shipped.
const NEXT_START = "document.getElementById('wizardNextBtn').addEventListener('click', "
const NEXT = (() => {
  const i = APP.indexOf(NEXT_START)
  if (i < 0) return ''
  return APP.slice(i + NEXT_START.length, APP.indexOf('\n})\n', i) + 2)
})()

type Call = { url: string; method: string; body?: unknown }
const deferred = <T,>() => {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}
const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body })

// The wizard's state and the Next listener and close question, wired to fakes. `answer` is the confirm dialog's reply.
function wizard(opts: { name?: string; desc?: string; answer?: boolean; avatar?: string | null; avatarFile?: { name: string } | null } = {}) {
  const toasts: { text: string; kind: unknown }[] = []
  const asked: string[] = []
  const calls: Call[] = []
  const pending: { url: string; d: ReturnType<typeof deferred<unknown>> }[] = []
  let loads = 0
  const field = (value: string) => ({ value, focused: 0, focus() { this.focused++ } })
  const agentName = field(opts.name ?? 'Kódos')
  const agentDesc = field(opts.desc ?? 'Kódot ír')
  const els: Record<string, { value: string; textContent?: string; focus?: () => void }> = {
    agentModelCustomModelId: { value: '' },
    agentEngine: { value: 'claude' },
    agentProfile: { value: 'default' },
    wizardGenStatus: { value: '', textContent: '' },
    wizardClaudeMd: { value: '' },
    wizardSoulMd: { value: '' },
    wizardCreateBtn: { value: '', disabled: false } as never,
  }
  const timers: (() => void)[] = []
  const api = new Function(
    'document', 'agentName', 'agentDesc', 'agentModel', 'agentWizardOverlay', 'fetch', 'showToast', 't', 'confirmDialog',
    'confirmUnsavedInputClose', 'updateWizardUI', 'renderWizardPendingBanner', 'loadAgents', 'setTimeout', 'avatarPick',
    'avatarFilePick', 'FormData',
    `let wizardStep = 1, wizardRun = 0, wizardCreatedName = '', generatedClaudeMd = '', generatedSoulMd = ''
     let wizardTextsLoaded = false, wizardPersonalityPending = null
     let selectedAvatar = avatarPick, selectedAvatarFile = avatarFilePick
     const readCodexLaunchInputs = () => null, codexSandboxPicked = () => null, codexOpenRefusal = () => null
     ${fn('reportWizardAgentLeft')}
     ${fn('confirmWizardClose')}
     const next = ${NEXT}
     return {
       next, confirmWizardClose,
       state: () => ({ wizardStep, wizardRun, wizardCreatedName, generatedClaudeMd, wizardTextsLoaded }),
       reopen: () => { wizardStep = 1; wizardRun++; wizardCreatedName = ''; generatedClaudeMd = ''; selectedAvatar = null; selectedAvatarFile = null },
       setStep: (s) => { wizardStep = s },
     }`,
  )(
    { getElementById: (id: string) => els[id] },
    agentName, agentDesc, { value: 'inherit' }, {},
    (url: string, init: { method?: string; body?: unknown } = {}) => {
      calls.push({ url, method: init.method || 'GET', body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body })
      const d = deferred<unknown>()
      pending.push({ url, d })
      return d.promise
    },
    (text: string, kind: unknown) => { toasts.push({ text, kind }) },
    (k: string, p?: Record<string, string>) => (p ? `${k} ${JSON.stringify(p)}` : k),
    async (o: { title: string }) => { asked.push(o.title); return opts.answer ?? true },
    async () => { asked.push('unsaved'); return opts.answer ?? true },
    () => {}, () => {},
    () => { loads++ },
    (f: () => void) => { timers.push(f) },
    opts.avatar ?? null,
    opts.avatarFile ?? null,
    class { entries: unknown[][] = []; append(...a: unknown[]) { this.entries.push(a) } },
  ) as {
    next: () => Promise<void>
    confirmWizardClose: () => Promise<boolean>
    state: () => { wizardStep: number; wizardRun: number; wizardCreatedName: string; generatedClaudeMd: string; wizardTextsLoaded: boolean }
    reopen: () => void
    setStep: (s: number) => void
  }
  // Answers the oldest open request, then lets the listener run on to its next await.
  const answer = async (status: number, body: unknown) => {
    const p = pending.shift()!
    p.d.resolve(json(status, body))
    for (let i = 0; i < 10; i++) await Promise.resolve()
    return p.url
  }
  // Answers the oldest open request with a body that cannot be read: a late error inside the create.
  const answerBroken = async () => {
    const p = pending.shift()!
    p.d.resolve({ ok: true, status: 200, json: async () => { throw new Error('broken body') } })
    for (let i = 0; i < 10; i++) await Promise.resolve()
    return p.url
  }
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
  return { api, toasts, asked, calls, pending, answer, answerBroken, settle, timers, loads: () => loads, agentName, agentDesc, els }
}

describe('the new-agent wizard: Next says what is missing, and a close during the create asks and reports', () => {
  it('the parts were found', () => {
    expect(NEXT).not.toBe('')
    for (const name of ['reportWizardAgentLeft', 'confirmWizardClose']) expect(fn(name), name).not.toBe('')
  })

  it('Next with no name, or no description: the focus goes there, a toast says why, and nothing is sent', async () => {
    for (const [o, key, which] of [
      [{ name: '  ' }, 'agents.wizard.name_required', 'agentName'],
      [{ desc: '' }, 'agents.wizard.desc_required', 'agentDesc'],
    ] as const) {
      const w = wizard(o)
      await w.api.next()
      expect(w[which].focused, key).toBe(1)
      expect(w.toasts).toEqual([{ text: key, kind: 'warn' }])
      expect(w.calls).toEqual([])
      expect(w.api.state().wizardStep).toBe(1)
    }
  })

  it('a create left alone still reaches its review (no regression)', async () => {
    const w = wizard()
    const run = w.api.next()
    expect(await w.answer(200, { name: 'kodos' })).toBe('/api/agents')
    expect(await w.answer(200, { claudeMd: 'C', soulMd: 'S' })).toBe('/api/agents/kodos')
    await run
    expect(w.timers).toHaveLength(1)
    w.timers[0]()
    expect(w.api.state()).toMatchObject({ wizardStep: 3, wizardCreatedName: 'kodos', generatedClaudeMd: 'C', wizardTextsLoaded: true })
    expect(w.els.wizardClaudeMd.value).toBe('C')
    expect(w.toasts).toEqual([])
  })

  it('closing during the create asks; a no keeps it running as before', async () => {
    const w = wizard({ answer: false })
    void w.api.next()
    expect(w.api.state().wizardStep).toBe(2)
    expect(await w.api.confirmWizardClose()).toBe(false)
    expect(w.asked).toEqual(['agents.wizard.close_generating_title'])
    expect(w.api.state().wizardRun).toBe(0)
  })

  it('a yes: the create finishes on its own, keeps the picked avatar, leaves the wizard alone, and reports the agent', async () => {
    const w = wizard({ avatar: '03_robot.png' })
    const run = w.api.next()
    expect(await w.api.confirmWizardClose()).toBe(true)
    expect(w.toasts).toEqual([]) // the agent is not there yet: the create reports it
    // Opened again meanwhile: the old create must not write into the new wizard.
    w.api.reopen()
    expect(await w.answer(200, { name: 'kodos' })).toBe('/api/agents')
    expect(await w.answer(200, {})).toBe('/api/agents/kodos/avatar')
    await run
    expect(w.calls.map((c) => `${c.method} ${c.url}`)).toEqual(['POST /api/agents', 'POST /api/agents/kodos/avatar'])
    expect(w.calls[1].body).toEqual({ galleryAvatar: '03_robot.png' })
    expect(w.api.state()).toMatchObject({ wizardStep: 1, wizardCreatedName: '', generatedClaudeMd: '' })
    expect(w.timers).toEqual([])
    expect(w.toasts).toEqual([{ text: 'agents.wizard.closed_not_started {"name":"kodos"}', kind: { kind: 'warn', duration: 12000 } }])
    expect(w.loads()).toBe(1)
  })

  it('a yes with an uploaded avatar file: the create sends the file picked for it, not the new wizard\'s', async () => {
    const w = wizard({ avatarFile: { name: 'me.png' } })
    const run = w.api.next()
    expect(await w.api.confirmWizardClose()).toBe(true)
    w.api.reopen() // the new wizard has no file
    await w.answer(200, { name: 'kodos' })
    expect(await w.answer(200, {})).toBe('/api/agents/kodos/avatar')
    await run
    expect(w.calls.map((c) => `${c.method} ${c.url}`)).toEqual(['POST /api/agents', 'POST /api/agents/kodos/avatar'])
    expect((w.calls[1].body as { entries: unknown[][] }).entries).toEqual([['avatar', { name: 'me.png' }, 'me.png']])
  })

  it('a late error of a closed create leaves the reopened wizard where it is, and reports the agent', async () => {
    const w = wizard()
    const run = w.api.next()
    await w.answer(200, { name: 'kodos' }) // created while the wizard was open: the detail fetch goes out
    expect(await w.api.confirmWizardClose()).toBe(true)
    w.api.reopen()
    w.api.setStep(2) // the new wizard is creating its own agent
    expect(await w.answerBroken()).toBe('/api/agents/kodos')
    await run
    expect(w.api.state()).toMatchObject({ wizardStep: 2, wizardCreatedName: '' })
    expect(w.toasts.map((x) => x.text)).toEqual(['common.error: broken body', 'agents.wizard.closed_not_started {"name":"kodos"}'])
  })

  it('a close on the review while Create is still starting the agent reports nothing: Create reports it', async () => {
    const w = wizard()
    const run = w.api.next()
    await w.answer(200, { name: 'kodos' })
    await w.answer(200, {})
    await run
    w.timers[0]()
    ;(w.els.wizardCreateBtn as unknown as { disabled: boolean }).disabled = true
    expect(await w.api.confirmWizardClose()).toBe(true)
    expect(w.toasts).toEqual([])
    expect(w.loads()).toBe(0)
  })

  it('a yes in the last moment, between the create and its review, reports it once', async () => {
    const w = wizard()
    const run = w.api.next()
    await w.answer(200, { name: 'kodos' })
    await w.answer(200, { claudeMd: 'C', soulMd: 'S' })
    await run
    expect(await w.api.confirmWizardClose()).toBe(true) // still step 2: the review opens 600 ms later
    w.timers[0]()
    expect(w.api.state().wizardStep).toBe(2)
    expect(w.toasts).toHaveLength(1)
    expect(w.toasts[0].text).toBe('agents.wizard.closed_not_started {"name":"kodos"}')
  })

  it('a failed create after a yes: the error toast only, no agent reported, the wizard left alone', async () => {
    const w = wizard()
    const run = w.api.next()
    await w.api.confirmWizardClose()
    w.api.reopen()
    await w.answer(409, { error: 'exists' })
    await run
    expect(w.toasts).toEqual([{ text: 'common.error: exists', kind: 'error' }])
    expect(w.api.state().wizardStep).toBe(1)
    expect(w.loads()).toBe(0)
  })

  it('closed on its review (or after Back) with the agent there: the unsaved question, and a yes reports the agent', async () => {
    for (const step of [3, 1]) {
      const w = wizard()
      const run = w.api.next()
      await w.answer(200, { name: 'kodos' })
      await w.answer(200, {})
      await run
      w.timers[0]()
      w.api.setStep(step)
      expect(await w.api.confirmWizardClose()).toBe(true)
      expect(w.asked).toEqual(['unsaved'])
      expect(w.toasts.map((x) => x.text)).toEqual(['agents.wizard.closed_not_started {"name":"kodos"}'])
      expect(w.loads()).toBe(1)
    }
  })

  it('a close with no agent yet (step 1) is the unsaved question only, and reports nothing', async () => {
    const w = wizard()
    expect(await w.api.confirmWizardClose()).toBe(true)
    expect(w.asked).toEqual(['unsaved'])
    expect(w.toasts).toEqual([])
  })

  it('the wizard registers this question, and a new open starts a new run', () => {
    expect(APP).toContain('attachOverlayCloseGuard(agentWizardOverlay, confirmWizardClose)')
    expect(APP).not.toContain('attachOverlayCloseGuard(agentWizardOverlay)\n')
    expect(fn('resetWizard')).toContain('wizardRun++')
  })

  it('every new text is there in both languages', () => {
    for (const key of ['name_required', 'desc_required', 'close_generating_title', 'close_generating', 'close_generating_ok', 'closed_not_started']) {
      expect(HU, key).toContain(`'agents.wizard.${key}':`)
      expect(EN, key).toContain(`'agents.wizard.${key}':`)
    }
  })
})
