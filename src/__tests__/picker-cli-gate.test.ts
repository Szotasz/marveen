/**
 * PICKERCLIKAPU923: the model picker is gated by the INSTALLED Claude Code
 * CLI, on the wire (/api/models/available), at the writers (POST/PUT model)
 * and in the served client. Both branches are measured, not declared:
 * measured version -> unsupported models refused / disabled; unmeasured ->
 * nothing refused, hint shown.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tryHandleAgents, refuseIfCliCannotLaunch } from '../web/routes/agents.js'
import { measureClaudeCliVersion, resetClaudeCliVersionCache, CLI_VERSION_OVERRIDE_ENV } from '../web/claude-cli-version.js'
import type { RouteContext } from '../web/routes/types.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO = join(__dirname, '..', '..')
const indexHtml = readFileSync(join(REPO, 'web', 'index.html'), 'utf8')
const appSource = readFileSync(join(REPO, 'web', 'app.js'), 'utf8')
const hu = readFileSync(join(REPO, 'web', 'lang', 'hu.js'), 'utf8')
const en = readFileSync(join(REPO, 'web', 'lang', 'en.js'), 'utf8')

const savedEnv = process.env[CLI_VERSION_OVERRIDE_ENV]
afterAll(() => { if (savedEnv === undefined) delete process.env[CLI_VERSION_OVERRIDE_ENV]; else process.env[CLI_VERSION_OVERRIDE_ENV] = savedEnv })
beforeEach(() => resetClaudeCliVersionCache())

async function getModels(): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = new EventEmitter() as unknown as RouteContext['req']
  let status = 200; let body = ''
  const res = { statusCode: 200, setHeader() {}, writeHead(s: number) { status = s }, end(chunk?: string) { body = String(chunk ?? '') } } as unknown as RouteContext['res']
  const url = new URL('http://127.0.0.1/api/models/available')
  const handled = await tryHandleAgents({ req, res, path: '/api/models/available', method: 'GET', url } as RouteContext, join(REPO, 'web'))
  expect(handled).toBe(true)
  return { status, body: JSON.parse(body) }
}

describe('measurer override and cache', () => {
  it('the env override is a measurement: a version filters, an empty value is UNMEASURED', async () => {
    process.env[CLI_VERSION_OVERRIDE_ENV] = '2.1.110 (Claude Code)'
    expect((await measureClaudeCliVersion()).version).toBe('2.1.110')
    process.env[CLI_VERSION_OVERRIDE_ENV] = ''
    const r = await measureClaudeCliVersion()
    expect(r.version).toBeNull()
    expect(r.error).toBeTruthy()
  })
})

describe('/api/models/available carries the gate', () => {
  it('MEASURED 2.1.110: cli.version set, claudeSupport lists fable-5-1, fable-5-2, haiku-5-5, opus-5-5, opus-5-6, sonnet-5-5 and sonnet-5-6, and the claude array is in sync with the picker', async () => {
    process.env[CLI_VERSION_OVERRIDE_ENV] = '2.1.110'
    const { status, body } = await getModels()
    expect(status).toBe(200)
    expect((body.cli as { version: string }).version).toBe('2.1.110')
    const s = body.claudeSupport as { measured: boolean; unsupported: Array<{ id: string }> }
    expect(s.measured).toBe(true)
    expect(s.unsupported.map((u) => u.id).sort()).toEqual(['claude-fable-5-1', 'claude-fable-5-2', 'claude-haiku-5-5', 'claude-opus-5-5', 'claude-opus-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5-6'])
    const ids = (body.claude as Array<{ id: string }>).map((m) => m.id)
    for (const id of ['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-6[1m]', 'claude-opus-5-5[1m]', 'claude-opus-5', 'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-haiku-5-5', 'claude-haiku-4-5']) expect(ids).toContain(id)
    // Opus 5.5: ONLY the 1M variant is offered (owner decision 2026-09-23); the plain id is gone from the API too.
    expect(ids).not.toContain('claude-opus-5-5')
    expect(ids).not.toContain('claude-opus-5-6')
    // the picker markup offers exactly the same Claude ids the API lists
    for (const id of ids) expect(indexHtml, id).toContain(`<option value="${id}"`)
  })
  it('UNMEASURED: cli.version null with an error, claudeSupport.measured false and NOTHING unsupported (fail-open)', async () => {
    process.env[CLI_VERSION_OVERRIDE_ENV] = ''
    const { body } = await getModels()
    expect((body.cli as { version: null; error: string }).version).toBeNull()
    expect((body.cli as { error: string }).error).toBeTruthy()
    const s = body.claudeSupport as { measured: boolean; unsupported: unknown[] }
    expect(s.measured).toBe(false)
    expect(s.unsupported).toEqual([])
  })
})

describe('the 1M variant is what the picker offers, and the gate applies the 2.1.280 minimum to it', () => {
  // The table is keyed on the base id; the bracket suffix is stripped before the lookup. Now that the
  // plain id is no longer offered, this is the variant customers actually pick, so it is pinned on its own.
  it('MEASURED 2.1.110 and 2.1.278 list claude-opus-5-5 as unsupported, which covers the [1m] variant; 2.1.280 does not', async () => {
    for (const v of ['2.1.110', '2.1.278']) {
      process.env[CLI_VERSION_OVERRIDE_ENV] = v
      const { body } = await getModels()
      const s = body.claudeSupport as { unsupported: Array<{ id: string; minCli: string }> }
      const hit = s.unsupported.find((u) => u.id === 'claude-opus-5-5')
      expect(hit, v).toBeDefined()
      expect(hit!.minCli).toBe('2.1.280')
      expect(await refuseIfCliCannotLaunch('claude-opus-5-5[1m]'), v).not.toBeNull()
    }
    process.env[CLI_VERSION_OVERRIDE_ENV] = '2.1.280'
    const { body } = await getModels()
    // Opus 5.5 is launchable on 2.1.280; only Sonnet 5.5 (min 2.1.283) and Haiku 5.5 (min 2.1.284) remain unsupported there
    expect((body.claudeSupport as { unsupported: Array<{ id: string }> }).unsupported.map((u) => u.id)).toEqual(['claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5'])
    expect(await refuseIfCliCannotLaunch('claude-opus-5-5[1m]')).toBeNull()
  })
})

describe('the writers are gated too (POST/PUT model)', () => {
  it('MEASURED 2.1.110 refuses opus-5-5 and fable-5-1 with 422 that names the versions, and lets opus-5 through', async () => {
    process.env[CLI_VERSION_OVERRIDE_ENV] = '2.1.110'
    const r = await refuseIfCliCannotLaunch('claude-opus-5-5[1m]')
    expect(r).not.toBeNull()
    expect(r!.installedCli).toBe('2.1.110')
    expect(r!.minCli).toBe('2.1.280')
    expect(String(r!.message)).toContain('2.1.110')
    expect(await refuseIfCliCannotLaunch('claude-fable-5-1')).not.toBeNull()
    expect(await refuseIfCliCannotLaunch('claude-opus-5')).toBeNull()
  })
  it('Haiku 5.5 is refused on 2.1.283 and let through on 2.1.284 (HAIKU55SELECTOR1008); Haiku 4.5 is never refused', async () => {
    process.env[CLI_VERSION_OVERRIDE_ENV] = '2.1.283'
    const r = await refuseIfCliCannotLaunch('claude-haiku-5-5')
    expect(r).not.toBeNull()
    expect(r!.minCli).toBe('2.1.284')
    expect(await refuseIfCliCannotLaunch('claude-haiku-4-5-20251001')).toBeNull()
    process.env[CLI_VERSION_OVERRIDE_ENV] = '2.1.284'
    expect(await refuseIfCliCannotLaunch('claude-haiku-5-5')).toBeNull()
  })
  it('Fable 5.2 is refused on the customer pin 2.1.112 and on 2.1.318 with its 2.1.319 minimum, and let through on 2.1.319 (FABLE52SELECTOR1109)', async () => {
    for (const v of ['2.1.112', '2.1.318']) {
      process.env[CLI_VERSION_OVERRIDE_ENV] = v
      const r = await refuseIfCliCannotLaunch('claude-fable-5-2')
      expect(r, v).not.toBeNull()
      expect(r!.minCli).toBe('2.1.319')
      expect(String(r!.message)).toContain(v)
      const { body } = await getModels()
      const hit = (body.claudeSupport as { unsupported: Array<{ id: string; minCli: string }> }).unsupported.find((u) => u.id === 'claude-fable-5-2')
      expect(hit?.minCli, v).toBe('2.1.319')
    }
    process.env[CLI_VERSION_OVERRIDE_ENV] = '2.1.319'
    expect(await refuseIfCliCannotLaunch('claude-fable-5-2')).toBeNull()
    // Both forms offer every CLI-gated id the API lists (create + edit select): one select alone is a half-shipped model.
    const gated = (body0: Record<string, unknown>) => (body0.claude as Array<{ id: string; minCli?: string }>).filter((m) => m.minCli)
    const { body } = await getModels()
    const entry = (body.claude as Array<{ id: string; minCli?: string }>).find((m) => m.id === 'claude-fable-5-2')
    expect(entry?.minCli).toBe('2.1.319')
    expect(gated(body).map((m) => m.id)).toContain('claude-fable-5-2')
    for (const m of gated(body)) expect(indexHtml.split(`<option value="${m.id}"`).length - 1, m.id).toBe(2)
  })
  it('UNMEASURED refuses nothing, including the models refused above', async () => {
    process.env[CLI_VERSION_OVERRIDE_ENV] = ''
    expect(await refuseIfCliCannotLaunch('claude-opus-5-5')).toBeNull()
    expect(await refuseIfCliCannotLaunch('claude-fable-5-1')).toBeNull()
    expect(await refuseIfCliCannotLaunch('claude-fable-5-2')).toBeNull()
  })
  it('the PUT handler consults the gate before writing the model (binding pin, not only the function)', () => {
    const src = readFileSync(join(REPO, 'src', 'web', 'routes', 'agents.ts'), 'utf8')
    const put = src.indexOf("if (data.model !== undefined) {")
    expect(put).toBeGreaterThan(-1)
    expect(src.slice(put, put + 400)).toContain('refuseIfCliCannotLaunch(String(data.model))')
    // The create checks live in agent-create.ts since MIOAGENTINSTALL1114 PR-I0: the gate is consulted there, and the
    // POST handler runs those checks. A codex-engine agent never runs the Claude CLI, so the gate skips it.
    const create = readFileSync(join(REPO, 'src', 'web', 'agent-create.ts'), 'utf8')
    const post = create.indexOf("const cliGate = opts.engine === 'codex' ? null : await refuseIfCliCannotLaunch(model)")
    expect(post).toBeGreaterThan(-1)
    // AGENTCREATEPR2-1119: the POST body runs them in createAgentFromSpec (agent-create.ts).
    expect(create.slice(create.indexOf('export async function createAgentFromSpec('))).toContain('await checkAgentCreatable(name, model, customProvider,')
  })
})

describe('the served client', () => {
  it('both selects offer Opus 5.5[1m] only (no plain claude-opus-5-5), and both carry a CLI hint element', () => {
    expect(indexHtml.split('<option value="claude-opus-5-5[1m]"').length - 1).toBe(2)
    // the plain claude-opus-5-5 option is NOT offered in either select (owner decision 2026-09-23)
    expect(indexHtml.split('<option value="claude-opus-5-5"').length - 1).toBe(0)
    expect(indexHtml).toContain('id="agentModelCliHint"')
    expect(indexHtml).toContain('id="editAgentModelCliHint"')
  })
  it('loadAvailableModels() applies the gate from data.claudeSupport, disables only non-current unsupported options, and shows the hint when unmeasured', () => {
    const start = appSource.indexOf('function applyClaudeCliGate(data)')
    expect(start).toBeGreaterThan(-1)
    const end = appSource.indexOf('async function loadAvailableModels()', start)
    const body = appSource.slice(start, end)
    expect(body).toContain('support.measured')
    expect(body).toContain('opt.disabled = opt.value !== current')
    expect(body).toContain("t('agents.model.cliUnmeasured')")
    expect(body).toContain("t('agents.model.cliUnsupported')")
    const loader = appSource.slice(end, appSource.indexOf('\n// --- OpenRouter manual-list curation', end))
    expect(loader).toContain('applyClaudeCliGate(data)')
  })
  it('both languages carry the four new keys', () => {
    for (const k of ['agents.model.opus55_1m', 'agents.model.cliUnsupported', 'agents.model.cliUnmeasured']) {
      expect(hu, k).toContain(`'${k}'`)
      expect(en, k).toContain(`'${k}'`)
    }
  })
})
