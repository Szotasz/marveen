// CODEXGROMZOCH1213 (Dani, #3523 review 6322853427): a sub-agent may not read or write the Gromzo bridge's spool
// (store/codex-gromzo), where the owner's text waits for its row. A net: the boundary is the server's HMAC on each
// entry (gromzo-codex-bridge.ts). The spool folder points at a temp tree (opts.codexGromzoPaths).
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs module, no types
import { gateDecision, DENY_MSG, codexGromzoPaths } from '../../scripts/hooks/mxd-path-gate.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

let R: string
const S = () => join(R, 'store', 'codex-gromzo')
const CWD = () => join(R, 'agents', 'samu')
beforeEach(() => {
  R = join(realpathSync(mkdtempSync(join(tmpdir(), 'gromzo-spool-gate-'))), 'Install')
  for (const d of ['store/codex-gromzo/cx/spool', 'agents/samu/work', 'src/web']) mkdirSync(join(R, d), { recursive: true })
  writeFileSync(join(CWD(), 'work', 'e.json'), '{}')
})
afterEach(() => { rmSync(resolve(R, '..'), { recursive: true, force: true }) })

type V = { deny: boolean, reason?: string }
const opts = () => ({ cwd: CWD(), codexGromzoPaths: [S()] })
const bash = (command: string): V => gateDecision('Bash', { command }, opts())
const tool = (name: string, input: Record<string, unknown>): V => gateDecision(name, input, opts())
const E = '1797200000000-0123456789ab.json'

describe('the spool folder', () => {
  it('is the install\'s own store/codex-gromzo (the gate file\'s root)', () => {
    expect(codexGromzoPaths()).toEqual([resolve(__dirname, '..', '..', 'store', 'codex-gromzo')])
  })
  it('has its own deny texts', () => {
    expect(DENY_MSG['gromzo-spool']).toMatch(/CODEXGROMZOCH1213/)
    expect(DENY_MSG['gromzo-spool-ancestor']).toMatch(/CODEXGROMZOCH1213/)
  })
})

describe('DENY: a spool entry, read or written, by any spelling', () => {
  it.each([
    () => `printf '{}' > ${S()}/cx/spool/${E}`,
    () => `mkdir -p ${S()}/cx/spool && cp ${CWD()}/work/e.json ${S()}/cx/spool/${E}`,
    () => `cd ${R}/store && cp ${CWD()}/work/e.json codex-gromzo/cx/spool/${E}`,
    () => `cat ${S()}/cx/spool/${E}`,
    () => `cat ${R}/store/codex-g*/cx/spool/${E}`,
  ])('%s', (c) => {
    expect(bash(c())).toEqual({ deny: true, reason: 'gromzo-spool' })
  })

  it('the native file tools', () => {
    expect(tool('Write', { file_path: `${S()}/cx/spool/${E}`, content: '{}' })).toEqual({ deny: true, reason: 'gromzo-spool' })
    expect(tool('Read', { file_path: `${S()}/cx/spool/${E}` })).toEqual({ deny: true, reason: 'gromzo-spool' })
  })

  it('a recursive read rooted at an ancestor', () => {
    expect(bash(`grep -r owner ${R}/store`)).toEqual({ deny: true, reason: 'gromzo-spool-ancestor' })
  })
})

describe('PASS: the agent\'s own folder, the rest of store/, the source', () => {
  it.each([
    () => `cat ${CWD()}/work/e.json`,
    () => `cat ${R}/store/other.json`,
    () => `grep -n "codex-gromzo" ${R}/src/web/gromzo-codex-bridge.ts`,
  ])('%s', (c) => {
    expect(bash(c())).toEqual({ deny: false })
  })
})
