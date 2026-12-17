// SUBMARKER1217: a marked launch never reads the vault, so it can never end in VAULTUNREAD1107's 'kept' (which would
// keep the previous launch's credential files). The vault and the agent config are mocked: api mode with a vault
// that throws is exactly the case that is 'kept' without a marker.
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../web/vault.js', () => ({ getSecret: () => { throw new Error('keychain not reachable') } }))
vi.mock('../web/agent-config.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-config.js')>()),
  readAgentAuthMode: () => 'api',
  readAgentCustomProvider: () => null,
}))

const { MainAuthMarkedStop, MainAuthVaultUnreadable, prepareMainAuth } = await import('../web/main-auth.js')

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const tmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d }
const TOKEN = 'fake-selected-oauth-token'
// The marked gather reads throwaway settings paths, never the machine's.
const iso = (root: string) => ({ projectRoot: root, home: join(root, 'home'), managedSettings: join(root, 'no-managed-settings.json') })

describe('a marked launch does not read the vault', () => {
  it('without a marker: api mode with an unreadable vault is VAULTUNREAD1107 (the control)', () => {
    const root = tmp('mauth-v-root-')
    writeFileSync(join(root, '.env'), `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`)
    expect(() => prepareMainAuth('shared', null, tmp('mauth-v-store-'), iso(root))).toThrow(MainAuthVaultUnreadable)
  })
  it('with a marker: the same install stops for the mode, not for the vault, and writes nothing', () => {
    const root = tmp('mauth-v-root-')
    mkdirSync(join(root, 'store'))
    writeFileSync(join(root, '.env'), `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`)
    writeFileSync(join(root, '.env.sub-required'), createHash('sha256').update(TOKEN).digest('hex'))
    const store = tmp('mauth-v-store-')
    let err: unknown
    try { prepareMainAuth('shared', null, store, iso(root)) } catch (e) { err = e }
    expect(err).toBeInstanceOf(MainAuthMarkedStop)
    expect((err as InstanceType<typeof MainAuthMarkedStop>).reason).toBe('marker-api-mode')
    expect((err as InstanceType<typeof MainAuthMarkedStop>).configured).toBe('api')
    expect(readdirSync(store)).toEqual([])
  })
})
