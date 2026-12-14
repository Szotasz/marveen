// CODEXHOMESGATE1213: a sub-agent may not read or write the per-agent Codex homes (store/codex-homes), where a Codex
// agent's login lives; its own work folder, the rest of store/ and the source stay free. Decisions only: nothing here
// reads or writes a login. The homes folder points at a temp tree (opts.codexHomesPaths).
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs module, no types
import { gateDecision, DENY_MSG, codexHomesPaths } from '../../scripts/hooks/mxd-path-gate.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

let R: string
const H = () => join(R, 'store', 'codex-homes')
const CWD = () => join(R, 'agents', 'samu')
beforeEach(() => {
  R = join(realpathSync(mkdtempSync(join(tmpdir(), 'codex-homes-gate-'))), 'Install')
  for (const d of ['store/codex-homes/cx', 'agents/samu/work', 'src/web']) mkdirSync(join(R, d), { recursive: true })
  writeFileSync(join(H(), 'cx', 'auth.json'), '{}')
})
afterEach(() => { rmSync(resolve(R, '..'), { recursive: true, force: true }) })

type V = { deny: boolean, reason?: string }
const opts = () => ({ cwd: CWD(), codexHomesPaths: [H()] })
const bash = (command: string): V => gateDecision('Bash', { command }, opts())
const tool = (name: string, input: Record<string, unknown>): V => gateDecision(name, input, opts())

describe('the homes folder', () => {
  it('is the install\'s own store/codex-homes (the gate file\'s root)', () => {
    expect(codexHomesPaths()).toEqual([resolve(__dirname, '..', '..', 'store', 'codex-homes')])
  })
  it('has its own deny texts', () => {
    expect(DENY_MSG['codex-home']).toMatch(/CODEXHOMESGATE1213/)
    expect(DENY_MSG['codex-ancestor']).toMatch(/CODEXHOMESGATE1213/)
  })
})

describe('DENY: a Codex home, read or written, by any spelling', () => {
  it.each([
    () => `ln -s ${CWD()}/leak.txt ${H()}/cx/auth.json`,
    () => `ln -s ${CWD()}/homes ${H()}2 && mv ${H()}2 ${H()}`,
    () => `echo x > ${H()}/cx/auth.json`,
    () => `cat ${H()}/cx/auth.json`,
    () => 'cat ../../store/codex-homes/cx/auth.json',
    () => `cd ${R} && cat store/codex-homes/cx/auth.json`,
    () => `cat ${R}/store/codex-h*/cx/auth.json`,
    () => `D=${R}/store; cat $D/codex-homes/cx/auth.json`,
    () => `python3 -c "print(open('${H()}/cx/auth.json').read())"`,
  ])('%s', (c) => {
    expect(bash(c())).toEqual({ deny: true, reason: 'codex-home' })
  })

  it('the native file tools and an MCP path argument', () => {
    expect(tool('Read', { file_path: `${H()}/cx/auth.json` })).toEqual({ deny: true, reason: 'codex-home' })
    expect(tool('Write', { file_path: `${H()}/cx/auth.json`, content: '{}' })).toEqual({ deny: true, reason: 'codex-home' })
    expect(tool('Glob', { pattern: 'store/codex-homes/**', path: R })).toEqual({ deny: true, reason: 'codex-home' })
    expect(tool('mcp__fs__read_file', { path: `${H()}/cx/auth.json` })).toEqual({ deny: true, reason: 'codex-home' })
  })

  it('a recursive read rooted at an ancestor', () => {
    expect(bash(`grep -r token ${R}`)).toEqual({ deny: true, reason: 'codex-ancestor' })
    expect(tool('Grep', { pattern: 'x', path: `${R}/store` })).toEqual({ deny: true, reason: 'codex-ancestor' })
  })

  // The replay's one shape (Samu 96855, option A): from the install root a folder without a slash is read as the cwd walk.
  it('from the install root: a folder without a slash denies, the same folder with a slash passes', () => {
    const atRoot = (command: string): V => gateDecision('Bash', { command }, { cwd: R, codexHomesPaths: [H()] })
    expect(atRoot('grep -rn codexHomeFor src')).toEqual({ deny: true, reason: 'codex-ancestor' })
    expect(atRoot('rg codexHomeFor src')).toEqual({ deny: true, reason: 'codex-ancestor' })
    expect(atRoot('grep -rn codexHomeFor .')).toEqual({ deny: true, reason: 'codex-ancestor' })
    expect(atRoot('grep -rn codexHomeFor src/')).toEqual({ deny: false })
    expect(atRoot('grep -rn codexHomeFor ./src')).toEqual({ deny: false })
    expect(atRoot('rg codexHomeFor src/')).toEqual({ deny: false })
  })

  it('a command too deep to read: denied only when it names the homes folder', () => {
    const deep = (inner: string) => Array.from({ length: 12 }).reduce<string>((t) => `bash -c ${JSON.stringify(t)}`, inner)
    expect(bash(deep('ls codex-homes'))).toEqual({ deny: true, reason: 'budget' })
    expect(bash(deep('ls /tmp')).deny).toBe(false)
  })

  it('the ancestor text leads with the fix, the slashed form spelled out', () => {
    const first = String(DENY_MSG['codex-ancestor']).split(/\. /)[0]
    expect(first).toMatch(/perjellel/)
    expect(first).toContain('src/')
    expect(first).toContain('./src')
  })
})

describe('PASS: the agent\'s own folder, the rest of store/, the source', () => {
  it.each([
    () => `cat ${CWD()}/work/x.txt`,
    () => `echo x > ${CWD()}/work/x.txt`,
    () => `grep -rn codexHomeFor ${R}/src`,
    () => `cat ${R}/store/other.json`,
    () => `grep -n "codex-homes" ${R}/src/web/agent-engine.ts`,
  ])('%s', (c) => {
    expect(bash(c())).toEqual({ deny: false })
  })
  it('the Grep tool in the agent\'s own folder', () => {
    expect(tool('Grep', { pattern: 'x', path: CWD() })).toEqual({ deny: false })
  })
})

// CODEXHOMESGATE2-1213: an owner-set Codex home (codexConfigDir in the engine boundary store), outside store/codex-homes.
describe('an owner-set Codex home from the engine boundary store', () => {
  const B = () => join(R, 'store', 'agent-engine-boundary.json')
  const C = () => join(R, '..', 'own-codex')
  const write = (body: unknown) => writeFileSync(B(), typeof body === 'string' ? body : JSON.stringify(body))
  const homes = () => codexHomesPaths(B())

  it('lists every valid codexConfigDir after the default folder; anything else adds nothing', () => {
    const base = codexHomesPaths(join(R, 'store', 'missing.json'))
    expect(base).toHaveLength(1)
    for (const bad of ['{not json', '[]', '{"agents":[]}', '{"agents":null}', '{}']) {
      write(bad)
      expect(homes()).toEqual(base)
    }
    write({ version: 1, agents: {
      a: { engine: 'codex', codexConfigDir: C() },
      b: { engine: 'codex', codexConfigDir: 'relative/x' },
      c: { engine: 'codex', codexConfigDir: '~/x' },
      d: { engine: 'codex', codexConfigDir: '/opt/a/../b' },
      e: { engine: 'codex', codexConfigDir: '/opt/has space' },
      f: { engine: 'codex', codexConfigDir: '/opt/x~y' },
      g: { engine: 'codex', codexConfigDir: 7 },
      h: null,
      i: { engine: 'codex', codexConfigDir: C() },
      j: { engine: 'claude', pending: ['engine'], codexConfigDir: '/opt/pending-home' },
      k: { engine: 'claude' },
      // The launcher trims the value before it starts the agent, so the gate lists the trimmed folder too (Geri 97283).
      l: { engine: 'codex', codexConfigDir: '/opt/trailing-home  ' },
    } })
    expect(homes()).toEqual([...base, C(), '/opt/pending-home', '/opt/trailing-home'])
  })

  it('denies it like the default folder: by path, by a recursive read of its parent, by the file tools', () => {
    mkdirSync(C())
    writeFileSync(join(C(), 'auth.json'), '{}')
    write({ agents: { a: { engine: 'codex', codexConfigDir: C() } } })
    const o = { cwd: CWD(), codexHomesPaths: homes() }
    expect(gateDecision('Bash', { command: `cat ${C()}/auth.json` }, o)).toEqual({ deny: true, reason: 'codex-home' })
    expect(gateDecision('Bash', { command: `grep -r token ${resolve(C(), '..')}` }, o)).toEqual({ deny: true, reason: 'codex-ancestor' })
    expect(gateDecision('Read', { file_path: join(C(), 'auth.json') }, o)).toEqual({ deny: true, reason: 'codex-home' })
    expect(gateDecision('Bash', { command: `cat ${resolve(C(), '..')}/other.txt` }, o)).toEqual({ deny: false })
  })

  // Samu 42329: a command too deep to read, or a tool input too large to read, is judged by the homes' own names
  it('too deep or too large to read: denied when it names an owner-set home, ~/.codex as ".codex" only', () => {
    const deep = (inner: string) => Array.from({ length: 12 }).reduce<string>((t) => `bash -c ${JSON.stringify(t)}`, inner)
    const dot = join(R, '..', '.codex')
    const o = { cwd: CWD(), codexHomesPaths: [H(), C(), dot] }
    const run = (command: string): V => gateDecision('Bash', { command }, o)
    const parent = resolve(C(), '..')
    expect(run(`cd ${parent} && cat own-codex/auth.json`)).toEqual({ deny: true, reason: 'codex-home' })
    expect(run(deep('cat own-codex/auth.json'))).toEqual({ deny: true, reason: 'budget' })
    expect(run(deep('cat .codex/auth.json'))).toEqual({ deny: true, reason: 'budget' })
    expect(run(deep('ls codex-homes'))).toEqual({ deny: true, reason: 'budget' })
    expect(run(deep('cat other-codex/auth.json')).deny).toBe(false)
    expect(run(deep('echo codex && codex --version')).deny).toBe(false)
    // a home's name counts as a whole path part only: a short one does not catch a longer word
    const short = (command: string): V => gateDecision('Bash', { command }, { cwd: CWD(), codexHomesPaths: [H(), '/opt/cx'] })
    expect(short(deep('cat cx/auth.json'))).toEqual({ deny: true, reason: 'budget' })
    expect(short(deep('npx cxx && echo xcx')).deny).toBe(false)
    const big = (named: string) => ({ items: Array.from({ length: 20_002 }, () => 'x'), path: named })
    expect(gateDecision('mcp__x__y', big('own-codex/auth.json'), o)).toEqual({ deny: true, reason: 'budget' })
    expect(gateDecision('mcp__x__y', big('.codex/auth.json'), o)).toEqual({ deny: true, reason: 'budget' })
    expect(gateDecision('mcp__x__y', big('codex/auth.json'), o)).toEqual({ deny: false })
    // The same early branch also judges the Gromzo spool by its own name rule (Geri 97283).
    expect(gateDecision('mcp__x__y', big('store/codex-gromzo/cx/spool/x.json'), o)).toEqual({ deny: true, reason: 'budget' })
    expect(gateDecision('mcp__x__y', big('store/codex-gromz/x.json'), o)).toEqual({ deny: false })
  })
})
