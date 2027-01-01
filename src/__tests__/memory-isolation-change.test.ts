// MEMSHARED1104: named agents' memoryIsolation field changed on the owner's Gromzo approval (memory-isolation-change.ts,
// key AGENT_MEMORY_ISOLATION of setting_change). Covered: who is refused at the filing and at the approval, that exactly
// the named agents change, a write that fails for one of them, what the main agent is told, and the owner's cards.
// SANDBOX: the agents are a tmp dir, the DB is in memory, the Gromzo post is a seam; no agent is started.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SANDBOX = mkdtempSync(join(tmpdir(), 'memory-isolation-change-'))
const STORE = join(SANDBOX, 'store')
const AGENTS = join(SANDBOX, 'agents')
const h = vi.hoisted(() => ({ messages: [] as string[], failFor: '', beforeRename: null as null | ((to: string) => void) }))

vi.mock('node:fs', async (orig) => {
  const real = await orig<typeof import('node:fs')>()
  return { ...real, renameSync: (from: string, to: string) => { h.beforeRename?.(to); real.renameSync(from, to) } }
})
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: SANDBOX, STORE_DIR: STORE, MAIN_AGENT_ID: 'marveen', TELEGRAM_BOT_TOKEN: '' }))
vi.mock('../env.js', async (orig) => ({ ...(await orig<typeof import('../env.js')>()), readEnvFile: () => ({}) }))
vi.mock('../db.js', async (orig) => ({
  ...(await orig<typeof import('../db.js')>()),
  createAgentMessage: (_from: string, _to: string, text: string) => { h.messages.push(text); return 0 as never },
}))
vi.mock('../web/agent-config.js', async (orig) => {
  const real = await orig<typeof import('../web/agent-config.js')>()
  const path = (name: string) => join(AGENTS, name, 'agent-config.json')
  const read = (name: string) => JSON.parse(readFileSync(path(name), 'utf-8'))
  return {
    ...real,
    agentDir: (name: string) => join(AGENTS, name),
    listAgentNames: () => ['marveen', 'alpha', 'beta', 'gamma', 'codi', 'far'],
    listAllAgentNames: () => ['heartbeat', 'heartbeat-worker', 'alpha', 'beta', 'gamma', 'codi', 'far'],
    readAgentEngineConfigSafe: (name: string) => ({ engine: name === 'codi' ? 'codex' : 'claude' }),
    readAgentRemoteHost: (name: string) => (name === 'far' ? 'far-host' : null),
    readAgentRunAsUser: (name: string) => (existsSync(path(name)) && readFileSync(path(name), 'utf-8').includes('runAsUser') ? 'agentbeta' : null),
    readAgentMemoryIsolation: (name: string) => { try { return read(name).memoryIsolation === true } catch { return false } },
    writeAgentMemoryIsolation: (name: string, on: boolean) => {
      if (h.failFor.split(',').includes(name)) throw new Error('disk full')
      const { memoryIsolation: _old, ...rest } = read(name)
      writeFileSync(path(name), JSON.stringify(on ? { ...rest, memoryIsolation: true } : rest))
    },
  }
})

const db = await import('../db.js')
const store = await import('../settings-store.js')
const { canonicalJson } = await import('../web/agent-create-spec.js')
const { provisionMemoryBoundaryDir } = await import('../web/memory-boundary.js')
const { endMemoryIsolation, startMemoryIsolation } = await import('../web/memory-isolation-change.js')
const { ensureHeartbeatAgent } = await import('../web/heartbeat-agent-scaffold.js')
const sc = await import('../web/setting-change-approval.js')
const { renderSettingChange, settingChangeSpecProblem, settingChangeTitle } = await import('../web/setting-change-spec.js')
sc.registerSettingChangeConsumer()

afterAll(() => rmSync(SANDBOX, { recursive: true, force: true }))

const KEY = 'AGENT_MEMORY_ISOLATION'
const NAMES = ['alpha', 'beta', 'gamma', 'codi', 'far', 'marveen', 'heartbeat']
const config = (name: string) => JSON.parse(readFileSync(join(AGENTS, name, 'agent-config.json'), 'utf-8'))
const setIsolated = (name: string, on: boolean) => writeFileSync(join(AGENTS, name, 'agent-config.json'), JSON.stringify({ displayName: name, ...(on ? { memoryIsolation: true } : {}) }))
const isolated = () => NAMES.filter((n) => config(n).memoryIsolation === true)
const ask = (op: unknown, agents: unknown) => sc.fileSettingChange('marveen', { key: KEY, op, agents }, 'main_env', 'hu', async () => 'posted')
function idOf(r: { status: number; body: Record<string, unknown> }): string {
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return r.body.approvalId as string
}
function approve(id: string): string | null {
  const a = db.getApproval(id)!
  db.recordApprovalGromzoPost(id, 'd'.repeat(64), a.content_hash!)
  db.moveApprovalGromzoPost(id, 'pending', 'consuming')
  expect(db.decideApproval({ approvalId: id, status: 'approved', evidence: { channel: 'gromzo', mode: 'decision' }, expectedContentHash: a.content_hash! }).outcome).toBe('decided')
  return sc.settingChangeOutcome(id)
}
const specOf = (id: string) => JSON.parse((db.getDb().prepare('SELECT spec_json FROM setting_change_specs WHERE approval_id = ?').get(id) as { spec_json: string }).spec_json)
const log = () => db.getDb().prepare('SELECT old_value, new_value FROM config_change_log WHERE key = ?').all(KEY)

beforeEach(() => {
  db.initDatabase(':memory:')
  rmSync(AGENTS, { recursive: true, force: true })
  mkdirSync(STORE, { recursive: true })
  store.reloadOverridesForTest()
  for (const n of NAMES) { mkdirSync(join(AGENTS, n), { recursive: true }); setIsolated(n, false) }
  h.messages.length = 0; h.failFor = ''; h.beforeRename = null
})

describe('the change', () => {
  it('nothing is written at the filing; approved, exactly the named agents change, once', () => {
    const id = idOf(ask('on', ['beta', ' Alpha ', 'beta']))
    expect(specOf(id)).toEqual({ key: KEY, op: 'on', agents: ['alpha', 'beta'], requested_by: 'marveen' })
    expect(isolated()).toEqual([])
    expect(approve(id)).toBe('applied')
    expect([isolated(), config('alpha'), existsSync(join(AGENTS, 'alpha', '.git'))]).toEqual([['alpha', 'beta'], { displayName: 'alpha', memoryIsolation: true }, false])
    expect(log()).toEqual([{ old_value: 'off: alpha, beta', new_value: 'on: alpha, beta' }])
    expect(h.messages).toHaveLength(1)
    expect(h.messages[0]).toContain('bekapcsolását, és a szerver beírta: alpha, beta. Mindegyiknél a következő indulásakor hat')
    // the same approval again changes nothing
    setIsolated('alpha', false)
    sc.consumeSettingChange(db.getApproval(id)!)
    expect(isolated()).toEqual(['beta'])
    setIsolated('alpha', true)
    expect(approve(idOf(ask('off', ['alpha', 'beta'])))).toBe('applied')
    expect([isolated(), config('alpha')]).toEqual([[], { displayName: 'alpha' }])
  })

  it('refused at the filing, nothing stored', () => {
    setIsolated('gamma', true)
    const cases: Array<[unknown, unknown, number, string]> = [
      ['on', ['alpha', 'nobody'], 404, 'unknown_agent'], ['on', ['marveen'], 409, 'agent_refused'], ['on', ['alpha', 'heartbeat-worker'], 404, 'unknown_agent'],
      ['on', ['codi'], 409, 'agent_refused'], ['on', ['far'], 409, 'agent_refused'], ['on', ['alpha', 'gamma'], 409, 'no_change'], ['off', ['alpha'], 409, 'no_change'],
      ['on', [], 400, 'sorted list'], ['ON', ['alpha'], 400, 'takes op'], [true, ['alpha'], 400, 'takes op'], ['on', 'alpha', 400, 'takes op'], ['on', [1], 400, 'takes op'], ['on', undefined, 400, 'takes op'],
    ]
    for (const [op, agents, status, error] of cases) {
      const r = ask(op, agents)
      expect([r.status, r.body.error], JSON.stringify([op, agents])).toEqual([status, expect.stringContaining(error)])
    }
    expect(db.getDb().prepare('SELECT count(*) AS n FROM setting_change_specs').get()).toEqual({ n: 0 })
  })

  it('one of the agents changed since the filing: refused, nobody changes', () => {
    const id = idOf(ask('on', ['alpha', 'beta']))
    setIsolated('beta', true)
    expect(approve(id)).toBe('refused:changed_since_filing')
    expect(isolated()).toEqual(['beta'])
    expect(h.messages.join('\n')).toContain('nem futott le: changed_since_filing')
  })

  it('a write that fails for one agent: the others are written, and the outcome, the log and the message name both', () => {
    const id = idOf(ask('on', ['alpha', 'beta', 'gamma']))
    h.failFor = 'beta'
    expect(approve(id)).toBe('applied_partly:not_written:beta')
    expect([isolated(), log()]).toEqual([['alpha', 'gamma'], [{ old_value: 'off: alpha, gamma', new_value: 'on: alpha, gamma' }]])
    expect(h.messages.join('\n')).toContain('a szerver beírta: alpha, gamma.')
    expect(h.messages.join('\n')).toContain('NEM íródott be: beta.')
    db.initDatabase(':memory:'); h.messages.length = 0; h.failFor = 'alpha,beta'
    setIsolated('alpha', false)
    expect(approve(idOf(ask('on', ['alpha', 'beta'])))).toBe('failed:set_override:alpha: disk full')
    expect([isolated(), log(), h.messages.length]).toEqual([['gamma'], [], 1])
  })

  it('a stored spec with a right hash and a wrong content is refused after the hash', () => {
    const good = specOf(idOf(ask('on', ['alpha'])))
    expect(settingChangeSpecProblem(good)).toBeNull()
    const bad: Array<Record<string, unknown>> = [
      { ...good, value: 'x' }, { ...good, op: 'maybe' }, { ...good, agents: [] }, { ...good, agents: 'alpha' }, { ...good, agents: ['a b'] }, { ...good, agents: ['b', 'a'] },
      { ...good, agents: ['a', 'a'] }, { ...good, requested_by: 'a b' }, { ...good, agents: Array.from({ length: 51 }, (_, i) => `a${100 + i}`) },
    ]
    for (const [i, spec] of bad.entries()) {
      const json = canonicalJson(spec)
      const hash = createHash('sha256').update(json, 'utf8').digest('hex')
      const id = `bad-${i}`
      db.createApproval({ id, agent_id: 'marveen', category: 'setting_change', action_description: 'x', action_payload: null, timeout_at: Math.floor(Date.now() / 1000) + 3600, content_hash: hash })
      db.getDb().prepare('INSERT INTO setting_change_specs (approval_id, setting_key, spec_json, content_hash, requested_by, created_at) VALUES (?, ?, ?, ?, ?, 1)').run(id, KEY, json, hash, 'marveen')
      expect(approve(id), json).toBe('refused:spec_invalid')
    }
    expect(isolated()).toEqual([])
  })

  it('the start-up sweep names who was not written in an interrupted change, and does not run it again', () => {
    for (const [written, says] of [[['alpha', 'beta'], 'az írás megtörtént'], [['alpha'], 'nem történt meg (náluk: beta)'], [[], 'nem történt meg (náluk: alpha, beta)']] as const) {
      db.initDatabase(':memory:'); h.messages.length = 0
      for (const n of ['alpha', 'beta']) setIsolated(n, false)
      const id = idOf(ask('on', ['alpha', 'beta']))
      db.getDb().prepare("UPDATE approvals SET status = 'approved', consumed_at = 1 WHERE id = ?").run(id)
      db.getDb().prepare('UPDATE setting_change_specs SET consumed_at = 1 WHERE approval_id = ?').run(id)
      for (const n of written) setIsolated(n, true)
      expect(sc.sweepSettingChangeOnStart()).toEqual({ consumed: 0, interrupted: 1 })
      expect(h.messages.join('\n')).toContain(says)
      expect(isolated()).toEqual([...written])
    }
  })
})

describe('the way back', () => {
  it('off: the message names the agents whose .git the server will not remove', () => {
    for (const n of ['alpha', 'beta', 'gamma']) { setIsolated(n, true) }
    provisionMemoryBoundaryDir(join(AGENTS, 'alpha'))
    execFileSync('git', ['init', '--quiet'], { cwd: join(AGENTS, 'beta') })
    provisionMemoryBoundaryDir(join(AGENTS, 'gamma'))
    writeFileSync(join(AGENTS, 'gamma', '.git', 'packed-refs'), 'x')
    expect(approve(idOf(ask('off', ['alpha', 'beta', 'gamma'])))).toBe('applied')
    expect(h.messages.join('\n')).toContain('IZOLÁLT MARAD: beta, gamma.')
    // nothing is taken down before the agent's next start
    expect(existsSync(join(AGENTS, 'alpha', '.git'))).toBe(true)
  })

  it('at the start: our stub goes silently, a used one stays and is told once, a foreign one is not told', () => {
    const at = (n: string) => join(AGENTS, n)
    provisionMemoryBoundaryDir(at('alpha'))
    execFileSync('git', ['init', '--quiet'], { cwd: at('beta') })
    for (const n of ['alpha', 'beta', 'far']) endMemoryIsolation(n, at(n))
    expect([existsSync(join(at('alpha'), '.git')), existsSync(join(at('beta'), '.git')), h.messages]).toEqual([false, true, []])
    provisionMemoryBoundaryDir(at('gamma'))
    writeFileSync(join(at('gamma'), '.git', 'index'), 'x')
    endMemoryIsolation('gamma', at('gamma'))
    endMemoryIsolation('gamma', at('gamma'))
    expect(h.messages).toHaveLength(1)
    expect(h.messages[0]).toContain('gamma IZOLÁLT MARADT')
    expect(h.messages[0]).toContain('Ok: .git/index.')
    expect(existsSync(join(at('gamma'), '.git', 'index'))).toBe(true)
  })

  it('at the start: a missing, broken or unreadable config file is not "off"; the stub stays and the reason is told', () => {
    const at = join(AGENTS, 'alpha'), file = join(at, 'agent-config.json')
    const start = (): string[] => { h.messages.length = 0; endMemoryIsolation('alpha', at); return [...h.messages] }
    const broken: Array<[string, () => void]> = [
      ['agent-config.json hibás JSON', () => writeFileSync(file, '{"memoryIsolation": tr')],
      ['agent-config.json tartalma nem JSON-objektum', () => writeFileSync(file, '[]')],
      ['agent-config.json hiányzik', () => rmSync(file)],
      ['agent-config.json nem olvasható (EISDIR)', () => mkdirSync(file)],
    ]
    // with no stub of ours there is nothing to tell
    writeFileSync(file, '{')
    expect(start()).toEqual([])
    provisionMemoryBoundaryDir(at)
    for (const [why, spoil] of broken) {
      spoil()
      const told = start()
      expect([told.length, existsSync(join(at, '.git'))], why).toEqual([1, true])
      expect(told[0]).toContain(`nem derül ki, hogy a beállítása ki van-e kapcsolva: az ${why}.`)
      expect(start(), why).toEqual([])
    }
    rmSync(file, { recursive: true })
    writeFileSync(file, '{}')
    expect([start(), existsSync(join(at, '.git'))]).toEqual([[], false])
  })

  it('an agent that runs as another user: nothing is deleted in its folder, and both messages say so', () => {
    const at = join(AGENTS, 'beta')
    writeFileSync(join(at, 'agent-config.json'), JSON.stringify({ memoryIsolation: true, runAsUser: 'agentbeta' }))
    provisionMemoryBoundaryDir(at)
    expect(approve(idOf(ask('off', ['beta'])))).toBe('applied')
    expect(h.messages.join('\n')).toContain('IZOLÁLT MARAD: beta.')
    h.messages.length = 0
    endMemoryIsolation('beta', at)
    expect([h.messages.length, existsSync(join(at, '.git'))]).toEqual([1, true])
    expect(h.messages[0]).toContain('külön felhasználóval fut')
  })

  it('startAgentProcess takes the stub down only past its running check', () => {
    const src = readFileSync(new URL('../web/agent-process.ts', import.meta.url), 'utf-8')
    const off = 'if (!readAgentMemoryIsolation(name)) endMemoryIsolation(name, dir)'
    const running = src.lastIndexOf("if (isAgentRunning(name)) return { ok: false, error: 'Agent is already running' }", src.indexOf(off))
    expect(src.split(off)).toHaveLength(2)
    const on = src.indexOf('if (readAgentMemoryIsolation(name)) startMemoryIsolation(name, dir)')
    expect(on).toBeGreaterThan(0)
    expect(running).toBeGreaterThan(on)
  })
})

describe('the stub that cannot be made', () => {
  it('the main agent is told once, with the reason; one that is made is not told', () => {
    const at = join(AGENTS, 'alpha')
    rmSync(STORE, { recursive: true })
    startMemoryIsolation('alpha', at)
    startMemoryIsolation('alpha', at)
    expect([h.messages.length, existsSync(join(at, '.git'))]).toEqual([1, false])
    expect(h.messages[0]).toContain('alpha A KÖZÖS JEGYZETEKKEL INDUL')
    expect(h.messages[0]).toContain('Ok: ENOENT')
    mkdirSync(STORE)
    startMemoryIsolation('alpha', at)
    expect([h.messages.length, existsSync(join(at, '.git'))]).toEqual([1, true])
  })

  it.skipIf(process.getuid?.() === 0)('a stub that cannot be moved in is one reason, not a new one at every start', () => {
    const at = join(AGENTS, 'gamma')
    chmodSync(at, 0o555)
    try {
      startMemoryIsolation('gamma', at)
      startMemoryIsolation('gamma', at)
    } finally { chmodSync(at, 0o755) }
    expect(h.messages).toHaveLength(1)
    expect(h.messages[0]).toContain('memory-boundary-*')
  })

  it('a .git that appears while the stub is made isolates too: nothing is told', () => {
    const at = join(AGENTS, 'beta')
    h.beforeRename = (to) => { mkdirSync(to); writeFileSync(join(to, 'work'), 'mine') }
    startMemoryIsolation('beta', at)
    expect([h.messages, readdirSync(join(at, '.git'))]).toEqual([[], ['work']])
  })
})

describe('the heartbeat agent, whose file is written again at every dashboard start', () => {
  const at = join(AGENTS, 'heartbeat'), file = join(at, 'agent-config.json')
  const boot = (): { config: Record<string, unknown>; told: string[] } => {
    h.messages.length = 0
    ensureHeartbeatAgent()
    return { config: config('heartbeat'), told: [...h.messages] }
  }

  it('can be asked for, and what the owner approved stays after a dashboard start, both ways', () => {
    expect(approve(idOf(ask('on', ['alpha', 'heartbeat'])))).toBe('applied')
    expect(isolated()).toEqual(['alpha', 'heartbeat'])
    const on = boot()
    expect([on.config.memoryIsolation, on.config.model, on.config.displayName, on.told]).toEqual([true, expect.any(String), undefined, []])
    expect(approve(idOf(ask('off', ['heartbeat'])))).toBe('applied')
    provisionMemoryBoundaryDir(at)
    const off = boot()
    expect(['memoryIsolation' in off.config, off.told]).toEqual([false, []])
  })

  it('only the value true is kept', () => {
    for (const value of ['true', 1, false, null, {}]) {
      writeFileSync(file, JSON.stringify({ memoryIsolation: value }))
      expect('memoryIsolation' in boot().config, JSON.stringify(value)).toBe(false)
    }
  })

  it('a broken or missing file: with a stub of ours the field goes back in and it is told; without one, neither', () => {
    const spoils: Array<[string, () => void]> = [
      ['hibás JSON', () => writeFileSync(file, '{"memoryIsolation": tr')],
      ['nem JSON-objektum', () => writeFileSync(file, 'null')],
      ['hiányzik', () => rmSync(file)],
    ]
    for (const [why, spoil] of spoils) {
      spoil()
      const { config: c, told } = boot()
      expect(['memoryIsolation' in c, told], why).toEqual([false, []])
    }
    provisionMemoryBoundaryDir(at)
    for (const [why, spoil] of spoils) {
      spoil()
      const { config: c, told } = boot()
      expect([c.memoryIsolation, c.model, told.length], why).toEqual([true, expect.any(String), 1])
      expect(told[0]).toContain('heartbeat IZOLÁLT MARADT, és a memoryIsolation mezője BE LETT KAPCSOLVA')
      expect(told[0]).toContain(why)
      expect(boot().told, why).toEqual([])
    }
  })
})

describe('what the agent start loads', () => {
  const WEB = new URL('../web/', import.meta.url)
  /** The files that loading `entry` loads, by its static imports; an import of types only is not one. */
  function loaded(entry: URL): Map<string, string> {
    const from = new Map([[entry.pathname, '']])
    for (const [path] of from) {
      const src = readFileSync(path, 'utf-8')
      for (const m of src.matchAll(/^(?:import|export)\s+(?!type\b)(?:([^'";]*?)\s*from\s*)?['"](\.[^'"]+)\.js['"]/gm)) {
        const names = /^\{([^}]*)\}$/.exec(m[1]?.trim() ?? '')?.[1].split(',').map((n) => n.trim()).filter(Boolean)
        if (names?.length && names.every((n) => n.startsWith('type '))) continue
        const next = new URL(`${m[2]}.ts`, `file://${path}`).pathname
        if (!from.has(next)) from.set(next, path)
      }
    }
    return from
  }

  it('agent-process.ts does not load the agent routes, which load it', () => {
    const routes = new URL('routes/agents.ts', WEB).pathname
    const start = loaded(new URL('agent-process.ts', WEB))
    const chain: string[] = []
    for (let at = start.has(routes) ? routes : ''; at; at = start.get(at)!) chain.unshift(at.slice(WEB.pathname.length))
    expect(chain).toEqual([])
    // the walk sees what it has to: the module of this file, and the routes from where they are loaded
    expect(start.has(new URL('memory-isolation-change.ts', WEB).pathname)).toBe(true)
    expect(loaded(new URL('agent-create-spec.ts', WEB)).has(routes)).toBe(true)
  })
})

describe('the cards', () => {
  const spec = { key: KEY, op: 'on', agents: ['alpha', 'beta'], requested_by: 'marveen' }
  const text = (s: unknown, lang: 'hu' | 'en') => renderSettingChange(s as never, 'c'.repeat(64), lang)

  it('every name, who asked, what changes and when, the risk, the way back', () => {
    expect(text(spec, 'hu').split('\n')).toEqual([
      'Saját jegyzet-memória bekapcsolása 2 ügynöknek: alpha, beta',
      'Kérte: marveen (nem ellenőrzött: a kérő nevét semmi nem igazolja).',
      expect.stringContaining('a következő indulásuktól saját jegyzeteket vezetnek'),
      expect.stringContaining('Mit nyersz:'),
      expect.stringContaining('egymás új tanulságait nem kapják meg maguktól'),
      expect.stringContaining('semmi nem törlődik'),
      expect.stringContaining('Visszavonás: bármikor'),
      'Beállítás: AGENT_MEMORY_ISOLATION (on)', 'Ellenőrző kód: cccccccc',
    ])
    expect(text({ ...spec, op: 'off', agents: ['alpha'] }, 'hu')).toContain('Saját jegyzet-memória kikapcsolása 1 ügynöknél: alpha')
    expect(text(spec, 'en')).toContain('for 2 agents: alpha, beta')
    expect(text({ ...spec, op: 'off', agents: ['alpha'] }, 'en')).toContain('of 1 agent: alpha')
    expect([settingChangeTitle(spec as never, 'hu'), settingChangeTitle(spec as never, 'en')]).toEqual(['Ügynökök saját jegyzet-memóriája', "Agents' own note memory"])
  })
})
