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
