// The quarantine-reader's open posture leaves an ALLOWED_QUARANTINE line, like the listed quarantine tier does.
// The hook derives its repo root from its own path, so it runs from a temp tree (scripts/hooks + store) and the
// real store/ is not touched.
import { describe, it, expect, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'hooks')
const root = mkdtempSync(join(tmpdir(), 'marveen-egress-open-log-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
mkdirSync(join(root, 'scripts', 'hooks'), { recursive: true })
mkdirSync(join(root, 'store'), { recursive: true })
copyFileSync(join(SRC, 'egress-gate.mjs'), join(root, 'scripts', 'hooks', 'egress-gate.mjs'))
const LOG = join(root, 'store', 'egress-blocked.log')
const setList = (obj: object) => writeFileSync(join(root, 'store', 'egress-allowlist.json'), JSON.stringify(obj))
const run = (url: string, agentType = 'quarantine-reader') => spawnSync(process.execPath, [join(root, 'scripts', 'hooks', 'egress-gate.mjs')], {
  input: JSON.stringify({ tool_name: 'WebFetch', tool_input: { url }, agent_type: agentType }), encoding: 'utf-8',
})
const lines = () => (existsSync(LOG) ? readFileSync(LOG, 'utf-8') : '')

describe('the open reader tier is on record', () => {
  it('open posture, a host nobody listed: allowed and logged as ALLOWED_QUARANTINE', () => {
    setList({ domains: [], quarantine_reader_posture: 'denylist' })
    const r = run('https://never-listed.example.org/page')
    expect(r.stdout).not.toContain('"permissionDecision":"deny"')
    expect(lines()).toMatch(/ALLOWED_QUARANTINE url="https:\/\/never-listed\.example\.org\/page" reason="quarantine-reader open posture" agent_type="quarantine-reader"/)
  })

  it('the listed quarantine tier keeps its own line, unchanged', () => {
    setList({ domains: [], quarantine_domains: ['listed.example.org'] })
    run('https://listed.example.org/x')
    expect(lines()).toContain('url="https://listed.example.org/x" reason="quarantine-reader tier"')
  })

  it('the default posture refuses the same host and logs a BLOCKED line, no ALLOWED_QUARANTINE', () => {
    setList({ domains: [] })
    const before = lines()
    const r = run('https://never-listed.example.org/other')
    expect(r.stdout).toContain('"permissionDecision":"deny"')
    const added = lines().slice(before.length)
    expect(added).toContain('BLOCKED')
    expect(added).not.toContain('ALLOWED_QUARANTINE')
  })

  it('an ordinary builtin host stays quiet', () => {
    setList({ domains: [], quarantine_reader_posture: 'denylist' })
    const before = lines()
    run('https://api.github.com/x')
    expect(lines().slice(before.length)).not.toContain('ALLOWED_QUARANTINE')
  })
})
