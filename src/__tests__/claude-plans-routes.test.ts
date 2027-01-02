// PR2b route wiring: POST/PUT/DELETE /api/claude-plans and GET .../state.
// PR2c adds POST .../rotate, exercised through tryHandleClaudePlans() directly
// (mirrors approvals-notify.test.ts's fake req/res harness). PROJECT_ROOT
// points at a real temp dir so the CRUD round-trips through the actual
// atomic-write path. hardRestartMarveenChannels/restartAgentProcess are
// mocked -- this test must NEVER touch a real tmux session or process.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mkdtempSync, rmSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { encodeClaudeProjectDir } from '../claude-project-dir.js'

const tmpRoot = mkdtempSync(join(tmpdir(), 'marveen-claude-plans-routes-test-'))

vi.mock('../config.js', () => ({ PROJECT_ROOT: tmpRoot, MAIN_AGENT_ID: 'agent-a', DEFAULT_AGENT_MODEL: 'claude-opus-5', APP_TZ: 'Europe/Budapest' }))
// OWNERGATE2-1104: the route now imports the owner gate (routes/auth.js), whose import chain needs config exports this
// file's minimal config mock does not have. The gate is measured in owner-gate-round2.test.ts; here the caller is the owner.
vi.mock('../web/routes/auth.js', () => ({ mayActAsOwner: () => true, refuseOwner: () => {}, OWNER_SESSION_REQUIRED: { error: 'owner', code: 'owner_session_required' } }))

let rotationEnabled = '0'
let fleetEnabled = false
let mainIsolated = '0'
vi.mock('../settings-store.js', () => ({
  getEffectiveSettingValue: (key: string) => {
    if (key === 'CLAUDE_ROTATION_ENABLED') return rotationEnabled
    if (key === 'MAIN_AGENT_ISOLATED_CONFIG') return mainIsolated
    if (key === 'CLAUDE_ROTATION_FLEET') return fleetEnabled ? '1' : '0'
    return ''
  },
}))

const hardRestartMarveenChannels = vi.fn((): { ok: boolean; error?: string } => ({ ok: true }))
// 8c338dc4: the opt-in --continue restart of a main-agent rotation (its steps: main-rotation-continue.test.ts).
const restartMainForRotationContinue = vi.fn(
  async (): Promise<{ ok: boolean; mode: 'continue' | 'fresh-fallback'; error?: string }> => ({ ok: true, mode: 'continue' }),
)
vi.mock('../web/channel-monitor.js', () => ({
  hardRestartMarveenChannels: () => hardRestartMarveenChannels(),
  restartMainForRotationContinue: () => restartMainForRotationContinue(),
}))

const restartAgentProcess = vi.fn(
  async (_name: string, _opts?: unknown): Promise<{ ok: boolean; pid?: number; error?: string }> => ({ ok: true, pid: 123 }),
)
// The continue check's inputs (8c338dc4): the explicit and the active rotated config dir, the active
// token plan and the fleet token are set per test; the shared dir is the real path shape under the
// temp PROJECT_ROOT.
let explicitMainDir: string | null = null
let activeRotatedDir: string | null = null
let activeRotatedTokenId: string | null = null
let fleetTokenPresent = true
vi.mock('../web/agent-process.js', () => ({
  withTmuxBatch: (fn: () => unknown) => fn(),
  restartAgentProcess: (name: string, opts?: unknown) => restartAgentProcess(name, opts),
  resolveMainAgentConfigDir: () => explicitMainDir,
  resolveMainAgentRotatedConfigDir: () => activeRotatedDir,
  resolveMainAgentRotatedTokenSecretId: () => activeRotatedTokenId,
  hasFleetOauthToken: () => fleetTokenPresent,
  mainAgentSharedConfigDir: () => join(tmpRoot, '.channels-config'),
  planTokenPreflight: (name: string, secretId: string) => planTokenPreflight(name, secretId),
}))
// SUBPLANTOKEN1110: the launcher's own decision is tested in plan-token-launch.test.ts; here only how the route
// acts on it. Default: the agent may take the token.
const planTokenPreflight = vi.fn((_name: string, secretId: string): { kind: 'plan-token'; secretId: string } | { kind: 'refuse'; reason: string } => ({ kind: 'plan-token', secretId }))

// Fake vault: a plain in-memory Map, never touches the real encrypted store or
// macOS Keychain (see vault-master-key.test.ts for that machinery's own
// tests). This route's job is the PROMOTION lifecycle (raw token in -> vault
// reference out, cleaned up on failure/replacement/delete), not vault.ts
// itself.
const vaultSecrets = new Map<string, string>()
const setSecret = vi.fn((id: string, _label: string, value: string) => { vaultSecrets.set(id, value) })
const deleteSecret = vi.fn((id: string) => vaultSecrets.delete(id))
const getSecret = vi.fn((id: string) => vaultSecrets.get(id) ?? null)
vi.mock('../web/vault.js', () => ({ setSecret, deleteSecret, getSecret }))

// Fleet leg (CLAUDE_ROTATION_FLEET): its logic is tested in
// claude-plan-fleet-rotation.test.ts; here only "does the route start it, and
// only when the opt-in is on".
const runFleetLeg = vi.fn(async (_plan: { id: string }) => null)
vi.mock('../web/claude-plan-fleet-wiring.js', () => ({
  runFleetLeg: (p: { id: string }) => runFleetLeg(p),
}))

const { tryHandleClaudePlans, rotatePlan } = await import('../web/routes/claude-plans.js')
const { CLAUDE_PLANS_PATH, readClaudePlans } = await import('../web/claude-plans.js')
const { CLAUDE_PLANS_STATE_PATH } = await import('../web/claude-plans-state.js')
const { MAIN_ROTATION_MIN_GAP_MS } = await import('../web/claude-rotation-lock.js')

function fakeCtx(method: string, path: string, body?: unknown): { ctx: any; out: { status: number; body: any } } {
  const out: { status: number; body: any } = { status: 0, body: null }
  const res: any = {
    writeHead(status: number) { out.status = status; return res },
    end(chunk?: string) { if (chunk) out.body = JSON.parse(chunk) },
  }
  const url = new URL(`http://localhost:3420${path}`)
  const bodyStr = body === undefined ? '' : JSON.stringify(body)
  const req: any = {
    on(event: string, cb: (chunk?: Buffer) => void) {
      if (event === 'data' && bodyStr) cb(Buffer.from(bodyStr))
      if (event === 'end') cb()
    },
  }
  return { ctx: { req, res, path: url.pathname, method, url }, out }
}

function plan(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'pro',
    label: 'Personal PRO',
    configDir: '/opt/claude-pro',
    planType: 'personal',
    channelsAllowed: true,
    ...over,
  }
}

describe('tryHandleClaudePlans', () => {
  beforeEach(() => {
    if (existsSync(CLAUDE_PLANS_PATH)) rmSync(CLAUDE_PLANS_PATH)
    vaultSecrets.clear()
    setSecret.mockClear()
    deleteSecret.mockClear()
  })

  it('GET returns an empty list when no registry exists', async () => {
    const { ctx, out } = fakeCtx('GET', '/api/claude-plans')
    expect(await tryHandleClaudePlans(ctx)).toBe(true)
    expect(out.body).toEqual([])
  })

  it('POST creates a plan, then GET lists it', async () => {
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans', plan())
    expect(await tryHandleClaudePlans(ctx)).toBe(true)
    expect(out.status).toBe(201)
    expect(out.body).toMatchObject({ id: 'pro', label: 'Personal PRO' })

    const list = fakeCtx('GET', '/api/claude-plans')
    await tryHandleClaudePlans(list.ctx)
    expect(list.out.body.map((p: any) => p.id)).toEqual(['pro'])
  })

  it('POST rejects an invalid plan (400) without writing anything', async () => {
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans', plan({ planType: 'enterprise' }))
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(400)
    expect(existsSync(CLAUDE_PLANS_PATH)).toBe(false)
  })

  it('POST rejects a duplicate id (409)', async () => {
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan()).ctx)
    const dup = fakeCtx('POST', '/api/claude-plans', plan({ label: 'Second' }))
    await tryHandleClaudePlans(dup.ctx)
    expect(dup.out.status).toBe(409)
  })

  it('PUT updates an existing plan; a differing id in the body is ignored', async () => {
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan()).ctx)

    const { ctx, out } = fakeCtx('PUT', '/api/claude-plans/pro', plan({ id: 'someone-else', label: 'Renamed' }))
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(200)
    expect(out.body).toMatchObject({ id: 'pro', label: 'Renamed' })

    const list = fakeCtx('GET', '/api/claude-plans')
    await tryHandleClaudePlans(list.ctx)
    expect(list.out.body).toHaveLength(1)
    expect(list.out.body[0].label).toBe('Renamed')
  })

  it('tokenFile (38bc426b): kept when valid, dropped when not, and an edit without it keeps the stored one', async () => {
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ tokenFile: '/x/store/.claude-oauth-token' })).ctx)
    expect(readClaudePlans()[0].tokenFile).toBe('/x/store/.claude-oauth-token')
    // The dashboard edit form never sends tokenFile: the owner-set mapping survives the edit.
    const edit = fakeCtx('PUT', '/api/claude-plans/pro', plan({ label: 'Renamed' }))
    await tryHandleClaudePlans(edit.ctx)
    expect(edit.out.status).toBe(200)
    expect(readClaudePlans()[0]).toMatchObject({ label: 'Renamed', tokenFile: '/x/store/.claude-oauth-token' })
    // An explicit invalid value drops it (relative path, traversal).
    for (const bad of ['relative/token', '/x/../etc/passwd', '/x/a b']) {
      await tryHandleClaudePlans(fakeCtx('PUT', '/api/claude-plans/pro', plan({ tokenFile: bad })).ctx)
      expect(readClaudePlans()[0].tokenFile, bad).toBeUndefined()
    }
  })

  it('PUT on an unknown id returns 404', async () => {
    const { ctx, out } = fakeCtx('PUT', '/api/claude-plans/nope', plan())
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(404)
  })

  it('PUT with an invalid body returns 400 and leaves the plan untouched', async () => {
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan()).ctx)
    const { ctx, out } = fakeCtx('PUT', '/api/claude-plans/pro', plan({ channelsAllowed: 'yes' }))
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(400)

    const list = fakeCtx('GET', '/api/claude-plans')
    await tryHandleClaudePlans(list.ctx)
    expect(list.out.body[0].channelsAllowed).toBe(true)
  })

  it('DELETE removes a plan', async () => {
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan()).ctx)
    const { ctx, out } = fakeCtx('DELETE', '/api/claude-plans/pro')
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(200)
    expect(out.body).toEqual({ ok: true })

    const list = fakeCtx('GET', '/api/claude-plans')
    await tryHandleClaudePlans(list.ctx)
    expect(list.out.body).toEqual([])
  })

  it('DELETE on an unknown id returns 404', async () => {
    const { ctx, out } = fakeCtx('DELETE', '/api/claude-plans/nope')
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(404)
  })

  it('GET .../state reports an empty state when nothing has ever rotated', async () => {
    const { ctx, out } = fakeCtx('GET', '/api/claude-plans/state')
    expect(await tryHandleClaudePlans(ctx)).toBe(true)
    expect(out.body).toEqual({ activePlanByAgent: {}, plans: {} })
  })

  it('GET .../readiness answers { ready, blockers[], details[] } (not shadowed by the :id matcher)', async () => {
    const { ctx, out } = fakeCtx('GET', '/api/claude-plans/readiness')
    expect(await tryHandleClaudePlans(ctx)).toBe(true)
    expect(typeof out.body.ready).toBe('boolean')
    expect(Array.isArray(out.body.blockers)).toBe(true)
    // rotationEnabled defaults to '0' in this file.
    expect(out.body.blockers).toContain('rotation_disabled')
    expect(out.body.details.find((d: any) => d.code === 'rotation_disabled').message).toMatch(/CLAUDE_ROTATION_ENABLED/)
  })

  it('a plan literally named "state" cannot shadow the state route', async () => {
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ id: 'state' })).ctx)
    const { ctx, out } = fakeCtx('GET', '/api/claude-plans/state')
    await tryHandleClaudePlans(ctx)
    expect(out.body).toEqual({ activePlanByAgent: {}, plans: {} })
  })

  // Token-mode (2026-09-12): POST/PUT accept a raw `token` field as a
  // convenience over pre-populating the vault -- see ClaudePlan.tokenSecretId.
  describe('token-mode plans (raw token -> vault promotion)', () => {
    function tokenPlan(over: Record<string, unknown> = {}): Record<string, unknown> {
      return {
        id: 'marketing',
        label: 'Marketing Max 20x',
        token: 'test-fixture-not-a-real-token-marketing',
        planType: 'personal',
        channelsAllowed: true,
        ...over,
      }
    }

    it('POST promotes a raw token to the vault and never returns it', async () => {
      const { ctx, out } = fakeCtx('POST', '/api/claude-plans', tokenPlan())
      await tryHandleClaudePlans(ctx)
      expect(out.status).toBe(201)
      expect(out.body.tokenSecretId).toBe('claude-plan-token-marketing')
      expect(out.body.token).toBeUndefined()
      expect(vaultSecrets.get('claude-plan-token-marketing')).toBe('test-fixture-not-a-real-token-marketing')

      const onDisk = JSON.parse(readFileSync(CLAUDE_PLANS_PATH, 'utf8'))
      expect(onDisk[0].token).toBeUndefined()
      expect(onDisk[0].tokenSecretId).toBe('claude-plan-token-marketing')
    })

    it('POST cleans up the vault secret when the rest of the plan is invalid', async () => {
      const { ctx, out } = fakeCtx('POST', '/api/claude-plans', tokenPlan({ planType: 'enterprise' }))
      await tryHandleClaudePlans(ctx)
      expect(out.status).toBe(400)
      expect(vaultSecrets.has('claude-plan-token-marketing')).toBe(false)
    })

    it('POST cleans up the vault secret on a duplicate id (409)', async () => {
      await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', tokenPlan()).ctx)
      vaultSecrets.clear() // isolate the second call's own write
      const dup = fakeCtx('POST', '/api/claude-plans', tokenPlan({ label: 'Second' }))
      await tryHandleClaudePlans(dup.ctx)
      expect(dup.out.status).toBe(409)
      expect(vaultSecrets.has('claude-plan-token-marketing')).toBe(false)
    })

    it('DELETE removes the associated vault secret too (no orphan)', async () => {
      await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', tokenPlan()).ctx)
      expect(vaultSecrets.has('claude-plan-token-marketing')).toBe(true)

      await tryHandleClaudePlans(fakeCtx('DELETE', '/api/claude-plans/marketing').ctx)
      expect(vaultSecrets.has('claude-plan-token-marketing')).toBe(false)
    })

    it('PUT switching a plan FROM token-mode TO configDir-mode deletes the now-orphaned secret', async () => {
      await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', tokenPlan()).ctx)
      const { ctx, out } = fakeCtx('PUT', '/api/claude-plans/marketing', {
        label: 'Marketing Max 20x', configDir: '/opt/claude-marketing', planType: 'personal', channelsAllowed: true,
      })
      await tryHandleClaudePlans(ctx)
      expect(out.status).toBe(200)
      expect(out.body.configDir).toBe('/opt/claude-marketing')
      expect(vaultSecrets.has('claude-plan-token-marketing')).toBe(false)
    })

    it('rejects a plan with both token and configDir (400), without writing a vault secret', async () => {
      const { ctx, out } = fakeCtx('POST', '/api/claude-plans', tokenPlan({ configDir: '/opt/claude-marketing' }))
      await tryHandleClaudePlans(ctx)
      expect(out.status).toBe(400)
      expect(vaultSecrets.size).toBe(0)
    })

    // PR #1304 review (a): withTokenPromotedToVault used to write the new raw
    // token to the vault BEFORE validatePlan ran. On a PUT that carries an
    // otherwise-invalid body, the write landed on the SAME derived id as the
    // plan's existing (valid) secret, validation then failed, and the
    // failure-path cleanup deleted that same id -- an invalid 400 request
    // destroyed a working credential.
    it('an invalid PUT carrying a raw token leaves the existing secret intact', async () => {
      await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', tokenPlan()).ctx)
      expect(vaultSecrets.get('claude-plan-token-marketing')).toBe('test-fixture-not-a-real-token-marketing')
      setSecret.mockClear()
      deleteSecret.mockClear()

      const { ctx, out } = fakeCtx('PUT', '/api/claude-plans/marketing', tokenPlan({
        token: 'new-token-that-must-never-land', planType: 'enterprise',
      }))
      await tryHandleClaudePlans(ctx)
      expect(out.status).toBe(400)

      // Old secret survives, byte for byte -- neither overwritten nor deleted.
      expect(vaultSecrets.get('claude-plan-token-marketing')).toBe('test-fixture-not-a-real-token-marketing')
      expect(setSecret).not.toHaveBeenCalled()
      expect(deleteSecret).not.toHaveBeenCalled()
    })

    it('a VALID PUT with a new raw token does replace the secret value (contrast with the invalid case above)', async () => {
      await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', tokenPlan()).ctx)
      const { ctx, out } = fakeCtx('PUT', '/api/claude-plans/marketing', tokenPlan({ token: 'rotated-token-value' }))
      await tryHandleClaudePlans(ctx)
      expect(out.status).toBe(200)
      expect(vaultSecrets.get('claude-plan-token-marketing')).toBe('rotated-token-value')
    })

    // Duplicate-token guard (2026-09-26: two of six plans on a real install
    // carried the identical setup-token). Discriminating input: the SAME raw
    // token under a DIFFERENT plan id.
    it('POST rejects a token already stored for a different plan (409), writing nothing and never echoing the token', async () => {
      await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', tokenPlan()).ctx)
      setSecret.mockClear()
      const before = readFileSync(CLAUDE_PLANS_PATH, 'utf8')

      const { ctx, out } = fakeCtx('POST', '/api/claude-plans', tokenPlan({
        id: 'claude7', label: 'Claude 7', token: '  test-fixture-not-a-real-token-marketing  ',
      }))
      await tryHandleClaudePlans(ctx)
      expect(out.status).toBe(409)
      expect(out.body.error).toContain('marketing')
      expect(JSON.stringify(out.body)).not.toContain('test-fixture-not-a-real-token')
      expect(setSecret).not.toHaveBeenCalled()
      expect(vaultSecrets.has('claude-plan-token-claude7')).toBe(false)
      expect(readFileSync(CLAUDE_PLANS_PATH, 'utf8')).toBe(before)
    })

    it('PUT rejects switching a plan to a token another plan already holds (409), existing secret untouched', async () => {
      await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', tokenPlan()).ctx)
      await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', tokenPlan({ id: 'claude7', label: 'Claude 7', token: 'other-fixture-token' })).ctx)
      setSecret.mockClear()
      deleteSecret.mockClear()

      const { ctx, out } = fakeCtx('PUT', '/api/claude-plans/claude7', tokenPlan({ label: 'Claude 7' }))
      await tryHandleClaudePlans(ctx)
      expect(out.status).toBe(409)
      expect(vaultSecrets.get('claude-plan-token-claude7')).toBe('other-fixture-token')
      expect(setSecret).not.toHaveBeenCalled()
      expect(deleteSecret).not.toHaveBeenCalled()
    })

    it('PUT re-sending a plan\'s OWN token is not a duplicate (200)', async () => {
      await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', tokenPlan()).ctx)
      const { ctx, out } = fakeCtx('PUT', '/api/claude-plans/marketing', tokenPlan({ label: 'Renamed' }))
      await tryHandleClaudePlans(ctx)
      expect(out.status).toBe(200)
    })

    // PR #1304 review (b): tokenSecretId must be exactly this plan's own
    // derived id (claude-plan-token-<id>) -- nothing else, even if charset-valid.
    it('rejects a foreign tokenSecretId on POST (not the plan\'s own derived id)', async () => {
      const { ctx, out } = fakeCtx('POST', '/api/claude-plans', {
        id: 'marketing', label: 'Marketing', tokenSecretId: 'MARVEEN-CONNECTORS-PAT',
        planType: 'personal', channelsAllowed: true,
      })
      await tryHandleClaudePlans(ctx)
      expect(out.status).toBe(400)
      expect(vaultSecrets.size).toBe(0)
    })

    it('rejects a foreign tokenSecretId on PUT too, leaving the existing plan/secret untouched', async () => {
      await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', tokenPlan()).ctx)
      const { ctx, out } = fakeCtx('PUT', '/api/claude-plans/marketing', {
        label: 'Marketing', tokenSecretId: 'MARVEEN-CONNECTORS-PAT', planType: 'personal', channelsAllowed: true,
      })
      await tryHandleClaudePlans(ctx)
      expect(out.status).toBe(400)
      expect(vaultSecrets.get('claude-plan-token-marketing')).toBe('test-fixture-not-a-real-token-marketing')
      expect(deleteSecret).not.toHaveBeenCalled()
    })
  })

  // PR #1304 review (b), third required test: "a plan DELETE never removes a
  // non-prefixed secret". With validatePlan now rejecting any foreign
  // tokenSecretId, that state can no longer be reached through the route at
  // all (see the two tests above) -- so this exercises the guard function
  // ITSELF, the thing the DELETE handler actually calls, directly.
  describe('deleteOwnTokenSecret (PR #1304 review (b) defense in depth)', () => {
    it('deletes the plan\'s own derived secret id', async () => {
      const { deleteOwnTokenSecret } = await import('../web/routes/claude-plans.js')
      vaultSecrets.set('claude-plan-token-marketing', 'x')
      deleteOwnTokenSecret('marketing', 'claude-plan-token-marketing')
      expect(deleteSecret).toHaveBeenCalledWith('claude-plan-token-marketing')
      expect(vaultSecrets.has('claude-plan-token-marketing')).toBe(false)
    })

    it('never calls deleteSecret for an id that is not the plan\'s own derived id', async () => {
      const { deleteOwnTokenSecret } = await import('../web/routes/claude-plans.js')
      vaultSecrets.set('MARVEEN-CONNECTORS-PAT', 'live-prod-db-credential')
      deleteOwnTokenSecret('marketing', 'MARVEEN-CONNECTORS-PAT')
      expect(deleteSecret).not.toHaveBeenCalled()
      expect(vaultSecrets.has('MARVEEN-CONNECTORS-PAT')).toBe(true)
    })

    it('no-ops on a null/undefined secretId', async () => {
      const { deleteOwnTokenSecret } = await import('../web/routes/claude-plans.js')
      deleteOwnTokenSecret('marketing', undefined)
      deleteOwnTokenSecret('marketing', null)
      expect(deleteSecret).not.toHaveBeenCalled()
    })
  })
})

describe('POST /api/claude-plans/rotate (PR2c)', () => {
  const agentsDir = join(tmpRoot, 'agents')

  beforeEach(() => {
    if (existsSync(CLAUDE_PLANS_PATH)) rmSync(CLAUDE_PLANS_PATH)
    if (existsSync(CLAUDE_PLANS_STATE_PATH)) rmSync(CLAUDE_PLANS_STATE_PATH)
    if (existsSync(agentsDir)) rmSync(agentsDir, { recursive: true, force: true })
    rotationEnabled = '1'
    mainIsolated = '1'
    hardRestartMarveenChannels.mockClear().mockReturnValue({ ok: true })
    restartAgentProcess.mockClear().mockResolvedValue({ ok: true, pid: 123 })
    fleetEnabled = false
    runFleetLeg.mockClear()
  })

  async function seedTwoPlans() {
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ id: 'pro', label: 'Personal PRO' })).ctx)
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ id: 'team', label: 'Team Seat' })).ctx)
  }

  it('rejects with 400 when targetPlanId is missing', async () => {
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', {})
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(400)
  })

  it('rejects with 400 for an unknown targetPlanId', async () => {
    await seedTwoPlans()
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'nope' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(400)
    expect(hardRestartMarveenChannels).not.toHaveBeenCalled()
  })

  it('rejects with 400 when the target plan does not allow channels', async () => {
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ id: 'pro' })).ctx)
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ id: 'team', label: 'Team', channelsAllowed: false })).ctx)
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'team' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(400)
  })

  it('rejects with 409 when CLAUDE_ROTATION_ENABLED is off', async () => {
    await seedTwoPlans()
    rotationEnabled = '0'
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'team' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(409)
    expect(hardRestartMarveenChannels).not.toHaveBeenCalled()
  })

  it('rejects with 409 for the main agent when MAIN_AGENT_ISOLATED_CONFIG is off', async () => {
    await seedTwoPlans()
    mainIsolated = '0'
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'team' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(409)
    expect(hardRestartMarveenChannels).not.toHaveBeenCalled()
  })

  it('rejects with 409 for the main agent with fewer than 2 registered plans', async () => {
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ id: 'pro' })).ctx)
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'pro' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(409)
  })

  it('happy path (main agent, default agentId): writes state THEN restarts, in that order', async () => {
    await seedTwoPlans()
    const order: string[] = []
    hardRestartMarveenChannels.mockImplementation(() => { order.push('restart'); return { ok: true } })
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'team' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(200)
    expect(out.body).toEqual({ ok: true, agentId: 'agent-a', activePlanId: 'team', fleet: 'off' })
    expect(hardRestartMarveenChannels).toHaveBeenCalledTimes(1)
    // CLAUDE_ROTATION_FLEET off (default): the fleet is not touched at all.
    expect(runFleetLeg).not.toHaveBeenCalled()

    const state = fakeCtx('GET', '/api/claude-plans/state')
    await tryHandleClaudePlans(state.ctx)
    expect(state.out.body.activePlanByAgent).toEqual({ 'agent-a': 'team' })
  })

  it('CLAUDE_ROTATION_FLEET on: a main-agent rotation starts the fleet leg for the target plan', async () => {
    await seedTwoPlans()
    fleetEnabled = true
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'team' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(200)
    expect(out.body.fleet).toBe('started')
    await vi.waitFor(() => expect(runFleetLeg).toHaveBeenCalledTimes(1))
    expect(runFleetLeg.mock.calls[0][0].id).toBe('team')
  })

  it('CLAUDE_ROTATION_FLEET on: no fleet leg when the main restart itself failed', async () => {
    await seedTwoPlans()
    fleetEnabled = true
    hardRestartMarveenChannels.mockReturnValue({ ok: false, error: 'boom' })
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'team' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(500)
    await new Promise((r) => setTimeout(r, 20))
    expect(runFleetLeg).not.toHaveBeenCalled()
  })

  it('this is also how a first-ever assignment happens -- no separate bootstrap path', async () => {
    // No prior activePlanByAgent entry for agent-a: applyRotation just adds one.
    await seedTwoPlans()
    const { ctx } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'pro' })
    await tryHandleClaudePlans(ctx)
    const state = fakeCtx('GET', '/api/claude-plans/state')
    await tryHandleClaudePlans(state.ctx)
    expect(state.out.body.activePlanByAgent['agent-a']).toBe('pro')
  })

  it('returns 500 and does not report ok when the main-agent restart fails', async () => {
    await seedTwoPlans()
    hardRestartMarveenChannels.mockReturnValue({ ok: false, error: 'launchctl boom' })
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'team' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(500)
    expect(out.body.error).toContain('launchctl boom')
  })

  it('sub-agent path: 404 when the agent does not exist', async () => {
    await seedTwoPlans()
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { agentId: 'devy', targetPlanId: 'team' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(404)
    expect(restartAgentProcess).not.toHaveBeenCalled()
  })

  it('sub-agent path: writes claudePlan + restarts via restartAgentProcess, not the main-agent path', async () => {
    await seedTwoPlans()
    mkdirSync(join(agentsDir, 'devy'), { recursive: true })
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { agentId: 'devy', targetPlanId: 'team' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(200)
    expect(out.body).toEqual({ ok: true, agentId: 'devy', activePlanId: 'team' })
    // RESTARTWAKE927: the plan switch may cut a running turn, so it asks for the wake.
    expect(restartAgentProcess).toHaveBeenCalledWith('devy', { wake: { reason: 'plan-switch' } })
    expect(hardRestartMarveenChannels).not.toHaveBeenCalled()

    const state = fakeCtx('GET', '/api/claude-plans/state')
    await tryHandleClaudePlans(state.ctx)
    expect(state.out.body.activePlanByAgent.devy).toBe('team')
  })

  it('sub-agent path is NOT gated on MAIN_AGENT_ISOLATED_CONFIG or the 2-plan minimum', async () => {
    // Only design 6.2's main-agent precondition mentions isolation; a
    // sub-agent's claudePlan field is a normal per-agent setting already,
    // unrelated to the main agent's auth mode.
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ id: 'pro' })).ctx)
    mainIsolated = '0'
    mkdirSync(join(agentsDir, 'devy'), { recursive: true })
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { agentId: 'devy', targetPlanId: 'pro' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(200)
  })
})

// PLANROTATEDEADLOCK1115 PR1 (P2): the route's body is rotatePlan(); called directly it answers what the route sends.
describe('rotatePlan(): the route body as a function (PLANROTATEDEADLOCK1115 P2)', () => {
  const agentsDir = join(tmpRoot, 'agents')
  beforeEach(() => {
    if (existsSync(CLAUDE_PLANS_PATH)) rmSync(CLAUDE_PLANS_PATH)
    if (existsSync(CLAUDE_PLANS_STATE_PATH)) rmSync(CLAUDE_PLANS_STATE_PATH)
    if (existsSync(agentsDir)) rmSync(agentsDir, { recursive: true, force: true })
    rotationEnabled = '1'
    mainIsolated = '1'
    hardRestartMarveenChannels.mockClear().mockReturnValue({ ok: true })
    fleetEnabled = false
  })
  const seed = async () => {
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ id: 'pro', label: 'Personal PRO' })).ctx)
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ id: 'team', label: 'Team Seat' })).ctx)
  }

  it('the happy path: the same 200 body as the route, the same one restart', async () => {
    await seed()
    const r = await rotatePlan({ agentId: 'agent-a', targetPlanId: 'team', continue: false })
    expect(r).toEqual({ status: 200, payload: { ok: true, agentId: 'agent-a', activePlanId: 'team', fleet: 'off' } })
    expect(hardRestartMarveenChannels).toHaveBeenCalledTimes(1)
  })

  it('each refusal: the same status as the route, nothing restarted', async () => {
    await seed()
    for (const [label, setupFn, input, status] of [
      ['rotation off', () => { rotationEnabled = '0' }, { targetPlanId: 'team' }, 409],
      ['unknown target', () => {}, { targetPlanId: 'nope' }, 400],
      ['main not isolated', () => { mainIsolated = '0' }, { targetPlanId: 'team' }, 409],
    ] as const) {
      rotationEnabled = '1'
      mainIsolated = '1'
      ;(setupFn as () => void)()
      const direct = await rotatePlan({ agentId: 'agent-a', targetPlanId: input.targetPlanId, continue: false })
      const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', input)
      await tryHandleClaudePlans(ctx)
      expect([label, direct.status], label).toEqual([label, status])
      expect(out.status, label).toBe(direct.status)
      expect(out.body, label).toEqual(direct.payload)
    }
    expect(hardRestartMarveenChannels).not.toHaveBeenCalled()
  })
})

// PLANROTATEDEADLOCK1115 P5: the lastRotationAt guard on the route path (the leftover old agent task POSTs here with
// the dashboard token). The caller here is the owner (the auth mock): the dashboard button is guarded the same way.
describe('POST /api/claude-plans/rotate: the lastRotationAt guard (P5)', () => {
  const agentsDir = join(tmpRoot, 'agents')
  const stateOnDisk = () => JSON.parse(readFileSync(CLAUDE_PLANS_STATE_PATH, 'utf-8'))
  const setLastRotationAt = (ms: number) => {
    const s = stateOnDisk()
    writeFileSync(CLAUDE_PLANS_STATE_PATH, JSON.stringify({ ...s, backend: { ...(s.backend ?? {}), lastRotationAt: ms } }))
  }
  const post = async (targetPlanId: string, agentId?: string) => {
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId, ...(agentId ? { agentId } : {}) })
    await tryHandleClaudePlans(ctx)
    return out
  }
  beforeEach(async () => {
    if (existsSync(CLAUDE_PLANS_PATH)) rmSync(CLAUDE_PLANS_PATH)
    if (existsSync(CLAUDE_PLANS_STATE_PATH)) rmSync(CLAUDE_PLANS_STATE_PATH)
    if (existsSync(agentsDir)) rmSync(agentsDir, { recursive: true, force: true })
    rotationEnabled = '1'
    mainIsolated = '1'
    fleetEnabled = false
    hardRestartMarveenChannels.mockClear().mockReturnValue({ ok: true })
    restartAgentProcess.mockClear().mockResolvedValue({ ok: true, pid: 123 })
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ id: 'pro', label: 'Personal PRO' })).ctx)
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ id: 'team', label: 'Team Seat' })).ctx)
  })

  it('a successful main rotation records lastRotationAt; a second one within the gap is refused 429, nothing restarted', async () => {
    const before = Date.now()
    expect((await post('team')).status).toBe(200)
    expect(stateOnDisk().backend.lastRotationAt).toBeGreaterThanOrEqual(before)
    const second = await post('pro')
    expect(second.status).toBe(429)
    expect(second.body).toMatchObject({ code: 'rotation_too_soon' })
    expect(hardRestartMarveenChannels).toHaveBeenCalledTimes(1)
    expect(stateOnDisk().activePlanByAgent['agent-a']).toBe('team')
  })

  it('just inside the gap: refused; at the gap: allowed', async () => {
    expect((await post('team')).status).toBe(200)
    setLastRotationAt(Date.now() - MAIN_ROTATION_MIN_GAP_MS + 60_000)
    expect((await post('pro')).status).toBe(429)
    setLastRotationAt(Date.now() - MAIN_ROTATION_MIN_GAP_MS)
    expect((await post('pro')).status).toBe(200)
    expect(hardRestartMarveenChannels).toHaveBeenCalledTimes(2)
    expect(stateOnDisk().activePlanByAgent['agent-a']).toBe('pro')
  })

  it('rotatePlan() called directly (the backend tick) is guarded the same way', async () => {
    expect((await rotatePlan({ agentId: 'agent-a', targetPlanId: 'team', continue: false })).status).toBe(200)
    expect((await rotatePlan({ agentId: 'agent-a', targetPlanId: 'pro', continue: false })).status).toBe(429)
    expect(hardRestartMarveenChannels).toHaveBeenCalledTimes(1)
  })

  it('a failed restart records nothing, so the next try is not held back', async () => {
    hardRestartMarveenChannels.mockReturnValueOnce({ ok: false, error: 'boom' })
    expect((await post('team')).status).toBe(500)
    expect(stateOnDisk().backend?.lastRotationAt).toBeUndefined()
    expect((await post('team')).status).toBe(200)
  })

  it('the refusal says when the last switch was and what the gap is, and leaves the record as it was', async () => {
    expect((await post('team')).status).toBe(200)
    const recorded = stateOnDisk().backend.lastRotationAt
    const refused = await post('pro')
    expect(refused.body.error).toMatch(/switched 0 min ago; another switch is allowed 30 min after the last one/)
    expect(refused.body.lastRotationAt).toBe(recorded)
    expect(stateOnDisk().backend.lastRotationAt).toBe(recorded)
  })

  it('a sub-agent rotation is outside the guard (it does not restart the main agent) and records nothing', async () => {
    expect((await post('team')).status).toBe(200)
    const recorded = stateOnDisk().backend.lastRotationAt
    mkdirSync(join(agentsDir, 'iris'), { recursive: true })
    writeFileSync(join(agentsDir, 'iris', 'agent-config.json'), '{}')
    expect((await post('pro', 'iris')).status).toBe(200)
    expect(stateOnDisk().backend.lastRotationAt).toBe(recorded)
  })
})

describe('POST /api/claude-plans/rotate with "continue" (8c338dc4)', () => {
  const shared = join(tmpRoot, '.channels-config')
  const transcripts = join(shared, 'projects', encodeClaudeProjectDir(tmpRoot))
  const stateOnDisk = () => (existsSync(CLAUDE_PLANS_STATE_PATH) ? JSON.parse(readFileSync(CLAUDE_PLANS_STATE_PATH, 'utf-8')) : null)

  beforeEach(() => {
    if (existsSync(CLAUDE_PLANS_PATH)) rmSync(CLAUDE_PLANS_PATH)
    if (existsSync(CLAUDE_PLANS_STATE_PATH)) rmSync(CLAUDE_PLANS_STATE_PATH)
    if (existsSync(shared)) rmSync(shared, { recursive: true, force: true })
    rotationEnabled = '1'
    mainIsolated = '1'
    fleetEnabled = false
    explicitMainDir = null
    activeRotatedDir = null
    activeRotatedTokenId = null
    fleetTokenPresent = true
    vaultSecrets.clear()
    hardRestartMarveenChannels.mockClear().mockReturnValue({ ok: true })
    restartMainForRotationContinue.mockClear().mockResolvedValue({ ok: true, mode: 'continue' })
    restartAgentProcess.mockClear().mockResolvedValue({ ok: true, pid: 123 })
    runFleetLeg.mockClear()
  })

  async function seedTokenPlans() {
    for (const id of ['tok-a', 'tok-b']) {
      await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', {
        id, label: `Token ${id}`, token: `test-fixture-not-a-real-token-${id}`, planType: 'personal', channelsAllowed: true,
      }).ctx)
    }
  }

  it('token plan to token plan with a prior conversation: the --continue restart AFTER the state write, no fresh restart, mode in the response', async () => {
    await seedTokenPlans()
    mkdirSync(transcripts, { recursive: true })
    let planAtRestart: string | undefined
    restartMainForRotationContinue.mockImplementation(async () => {
      planAtRestart = stateOnDisk()?.activePlanByAgent?.['agent-a']
      return { ok: true, mode: 'continue' }
    })
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'tok-b', continue: true })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(200)
    expect(out.body).toEqual({ ok: true, agentId: 'agent-a', activePlanId: 'tok-b', fleet: 'off', mode: 'continue' })
    expect(planAtRestart).toBe('tok-b')
    expect(restartMainForRotationContinue).toHaveBeenCalledTimes(1)
    expect(hardRestartMarveenChannels).not.toHaveBeenCalled()
  })

  it('continue: false is the plain rotation: the fresh restart, and the response has no mode', async () => {
    await seedTokenPlans()
    mkdirSync(transcripts, { recursive: true })
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'tok-b', continue: false })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(200)
    expect(out.body).toEqual({ ok: true, agentId: 'agent-a', activePlanId: 'tok-b', fleet: 'off' })
    expect(hardRestartMarveenChannels).toHaveBeenCalledTimes(1)
    expect(restartMainForRotationContinue).not.toHaveBeenCalled()
  })

  it('a continue that is not a JSON boolean ("true") is 400: nothing written, nothing restarted', async () => {
    await seedTokenPlans()
    mkdirSync(transcripts, { recursive: true })
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'tok-b', continue: 'true' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(400)
    expect(out.body.error).toContain('continue must be a JSON boolean')
    expect(stateOnDisk()).toBeNull()
    expect(hardRestartMarveenChannels).not.toHaveBeenCalled()
    expect(restartMainForRotationContinue).not.toHaveBeenCalled()
  })

  it('to a plan with its own configDir: 409 config-dir-changes, nothing written, nothing restarted', async () => {
    await seedTokenPlans()
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ id: 'team', label: 'Team Seat', configDir: '/opt/claude-team' })).ctx)
    mkdirSync(transcripts, { recursive: true })
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'team', continue: true })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(409)
    expect(out.body.error).toContain('config-dir-changes')
    expect(stateOnDisk()).toBeNull()
    expect(hardRestartMarveenChannels).not.toHaveBeenCalled()
    expect(restartMainForRotationContinue).not.toHaveBeenCalled()
  })

  it('no prior conversation in the shared dir: 409 no-prior-session, nothing written, nothing restarted', async () => {
    await seedTokenPlans()
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'tok-b', continue: true })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(409)
    expect(out.body.error).toContain('no-prior-session')
    expect(stateOnDisk()).toBeNull()
    expect(restartMainForRotationContinue).not.toHaveBeenCalled()
  })

  it('no active plan and no fleet token (the main agent is on the shared ~/.claude): 409 config-dir-changes, nothing written', async () => {
    await seedTokenPlans()
    mkdirSync(transcripts, { recursive: true })
    fleetTokenPresent = false
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'tok-b', continue: true })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(409)
    expect(out.body.error).toContain('config-dir-changes')
    expect(stateOnDisk()).toBeNull()
    expect(hardRestartMarveenChannels).not.toHaveBeenCalled()
    expect(restartMainForRotationContinue).not.toHaveBeenCalled()
  })

  it('an active token plan without the fleet token keeps the shared dir: the --continue restart', async () => {
    await seedTokenPlans()
    mkdirSync(transcripts, { recursive: true })
    fleetTokenPresent = false
    activeRotatedTokenId = 'claude-plan-token-tok-a'
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'tok-b', continue: true })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(200)
    expect(out.body.mode).toBe('continue')
    expect(restartMainForRotationContinue).toHaveBeenCalledTimes(1)
  })

  it('the resume failed and the fresh fallback worked: 200 with mode fresh-fallback, the fleet leg as usual', async () => {
    await seedTokenPlans()
    mkdirSync(transcripts, { recursive: true })
    fleetEnabled = true
    restartMainForRotationContinue.mockResolvedValue({ ok: true, mode: 'fresh-fallback' })
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'tok-b', continue: true })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(200)
    expect(out.body).toEqual({ ok: true, agentId: 'agent-a', activePlanId: 'tok-b', fleet: 'started', mode: 'fresh-fallback' })
    await vi.waitFor(() => expect(runFleetLeg).toHaveBeenCalledTimes(1))
  })

  it('the continue restart failed altogether: 500 with its error, and no fleet leg', async () => {
    await seedTokenPlans()
    mkdirSync(transcripts, { recursive: true })
    fleetEnabled = true
    restartMainForRotationContinue.mockResolvedValue({ ok: false, mode: 'fresh-fallback', error: 'respawn-pane boom' })
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'tok-b', continue: true })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(500)
    expect(out.body.error).toContain('respawn-pane boom')
    await new Promise((r) => setTimeout(r, 20))
    expect(runFleetLeg).not.toHaveBeenCalled()
  })

  it('a sub-agent with continue: 400, its plan and its process untouched', async () => {
    await seedTokenPlans()
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { agentId: 'devy', targetPlanId: 'tok-b', continue: true })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(400)
    expect(out.body.error).toContain('main agent only')
    expect(stateOnDisk()).toBeNull()
    expect(restartAgentProcess).not.toHaveBeenCalled()
  })
})


describe('POST /api/claude-plans/rotate, sub-agent onto a TOKEN plan (SUBPLANTOKEN1110)', () => {
  const agentsDir = join(tmpRoot, 'agents')
  const statusDir = join(tmpRoot, 'store', 'plan-token-launch')
  const agentPlan = () => {
    const f = join(agentsDir, 'devy', 'agent-config.json')
    return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf-8')) as { claudePlan?: string }).claudePlan : undefined
  }
  // What the launched shell's helper (resolve-plan-token-env.mjs --status) writes; the restart mock plays it.
  const helperWrites = (state: string, reason?: string) => {
    mkdirSync(statusDir, { recursive: true })
    writeFileSync(join(statusDir, 'devy.json'), JSON.stringify({ state, secretId: 'claude-plan-token-tok-b', at: Date.now(), ...(reason ? { reason } : {}) }))
  }

  beforeEach(async () => {
    if (existsSync(CLAUDE_PLANS_PATH)) rmSync(CLAUDE_PLANS_PATH)
    if (existsSync(CLAUDE_PLANS_STATE_PATH)) rmSync(CLAUDE_PLANS_STATE_PATH)
    if (existsSync(agentsDir)) rmSync(agentsDir, { recursive: true, force: true })
    if (existsSync(statusDir)) rmSync(statusDir, { recursive: true, force: true })
    rotationEnabled = '1'
    mainIsolated = '1'
    fleetEnabled = false
    vaultSecrets.clear()
    planTokenPreflight.mockClear().mockImplementation((_n: string, secretId: string) => ({ kind: 'plan-token', secretId }))
    restartAgentProcess.mockClear().mockImplementation(async () => { helperWrites('plan-token'); return { ok: true, pid: 123 } })
    for (const id of ['tok-a', 'tok-b']) {
      await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', {
        id, label: `Token ${id}`, token: `test-fixture-not-a-real-token-${id}`, planType: 'personal', channelsAllowed: true,
      }).ctx)
    }
    mkdirSync(join(agentsDir, 'devy'), { recursive: true })
  })

  it('refused by the preflight (e.g. the secret is gone): 409, nothing written, no restart', async () => {
    planTokenPreflight.mockImplementation(() => ({ kind: 'refuse', reason: 'plan-token-missing-from-vault' }))
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { agentId: 'devy', targetPlanId: 'tok-b' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(409)
    expect(String(out.body.error)).toContain('plan-token-missing-from-vault')
    expect(agentPlan()).toBeUndefined()
    expect(existsSync(CLAUDE_PLANS_STATE_PATH) ? JSON.parse(readFileSync(CLAUDE_PLANS_STATE_PATH, 'utf-8')).activePlanByAgent?.devy : undefined).toBeUndefined()
    expect(restartAgentProcess).not.toHaveBeenCalled()
  })

  it('the preflight is asked with the plan\'s vault reference id, never a token', async () => {
    const { ctx } = fakeCtx('POST', '/api/claude-plans/rotate', { agentId: 'devy', targetPlanId: 'tok-b' })
    await tryHandleClaudePlans(ctx)
    expect(planTokenPreflight).toHaveBeenCalledWith('devy', 'claude-plan-token-tok-b')
  })

  it('success answers with what the restarted launch did: launchAuth plan-token, read back after the restart', async () => {
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { agentId: 'devy', targetPlanId: 'tok-b' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(200)
    expect(out.body).toEqual({ ok: true, agentId: 'devy', activePlanId: 'tok-b', launchAuth: 'plan-token' })
    expect(agentPlan()).toBe('tok-b')
    expect(JSON.stringify(out.body)).not.toContain('test-fixture-not-a-real-token')
  })

  it('the restarted launch did NOT get the token (helper failed): 502 with the read-back state, not ok', async () => {
    restartAgentProcess.mockImplementation(async () => { helperWrites('failed', 'vault-secret-unresolved'); return { ok: true, pid: 123 } })
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { agentId: 'devy', targetPlanId: 'tok-b' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(502)
    expect(out.body.ok).toBeUndefined()
    expect(out.body.launchAuth).toBe('failed')
    expect(out.body.reason).toBe('vault-secret-unresolved')
  })

  // QUOTAROTGROUP1223: the group executor's two extras.
  it('expectPlanId: a plan set by hand meanwhile is not overwritten, and nothing restarts', async () => {
    writeFileSync(join(agentsDir, 'devy', 'agent-config.json'), JSON.stringify({ claudePlan: 'by-hand' }))
    const r = await rotatePlan({ agentId: 'devy', targetPlanId: 'tok-b', continue: false, expectPlanId: 'tok-a' })
    expect([r.status, r.payload.code]).toEqual([409, 'plan_changed'])
    expect(agentPlan()).toBe('by-hand')
    expect(restartAgentProcess).not.toHaveBeenCalled()
    writeFileSync(join(agentsDir, 'devy', 'agent-config.json'), JSON.stringify({ claudePlan: 'tok-a' }))
    expect((await rotatePlan({ agentId: 'devy', targetPlanId: 'tok-b', continue: false, expectPlanId: 'tok-a' })).status).toBe(200)
    expect(agentPlan()).toBe('tok-b')
  })

  it('expectPlanId holds for the main agent too, against its recorded plan', async () => {
    writeFileSync(CLAUDE_PLANS_STATE_PATH, JSON.stringify({ activePlanByAgent: { 'agent-a': 'by-hand' }, plans: {} }))
    hardRestartMarveenChannels.mockClear().mockReturnValue({ ok: true })
    const r = await rotatePlan({ agentId: 'agent-a', targetPlanId: 'tok-b', continue: false, expectPlanId: 'tok-a' })
    expect([r.status, r.payload.code]).toEqual([409, 'plan_changed'])
    expect(JSON.parse(readFileSync(CLAUDE_PLANS_STATE_PATH, 'utf-8')).activePlanByAgent).toEqual({ 'agent-a': 'by-hand' })
    expect(hardRestartMarveenChannels).not.toHaveBeenCalled()
  })

  // PLANSWITCHAPPR1229: the plan_switch consumer's extras.
  it('ownerApproved works with the rotation off, restart: false only writes the plan; the route takes neither', async () => {
    rotationEnabled = '0'
    try {
      const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { agentId: 'devy', targetPlanId: 'tok-b', ownerApproved: true, restart: false })
      await tryHandleClaudePlans(ctx)
      expect(out.status).toBe(409)
      expect(agentPlan()).toBeUndefined()
      const r = await rotatePlan({ agentId: 'devy', targetPlanId: 'tok-b', continue: false, expectPlanId: null, ownerApproved: true, restart: false })
      expect(r).toEqual({ status: 200, payload: { ok: true, agentId: 'devy', activePlanId: 'tok-b', restarted: false } })
      expect(agentPlan()).toBe('tok-b')
      expect(restartAgentProcess).not.toHaveBeenCalled()
      // expectPlanId null: the agent had no plan of its own, and now it has one
      expect((await rotatePlan({ agentId: 'devy', targetPlanId: 'tok-b', continue: false, expectPlanId: null, ownerApproved: true })).status).toBe(409)
    } finally { rotationEnabled = '1' }
  })

  it('restore: back to a plan that is no rotation target; without it that plan is refused, on the route always', async () => {
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', {
      id: 'closed', label: 'Closed', token: 'test-fixture-not-a-real-token-closed', planType: 'personal', channelsAllowed: false,
    }).ctx)
    expect((await rotatePlan({ agentId: 'devy', targetPlanId: 'closed', continue: false })).status).toBe(400)
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { agentId: 'devy', targetPlanId: 'closed', restore: true })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(400)
    expect(agentPlan()).toBeUndefined()
    expect((await rotatePlan({ agentId: 'devy', targetPlanId: 'closed', continue: false, restore: true })).status).toBe(200)
    expect(agentPlan()).toBe('closed')
  })

  it('a configDir plan keeps the old answer shape (no preflight, no launchAuth)', async () => {
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ id: 'team', label: 'Team Seat' })).ctx)
    restartAgentProcess.mockImplementation(async () => ({ ok: true, pid: 123 }))
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { agentId: 'devy', targetPlanId: 'team' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(200)
    expect(out.body).toEqual({ ok: true, agentId: 'devy', activePlanId: 'team' })
    expect(planTokenPreflight).not.toHaveBeenCalled()
  })
})

// K1 (ROTSLACK1111, Dani 75718, Samu 75723): a label with a line break or a control character is refused on both write
// paths (the value never echoed); one already on disk is still read, the heartbeat flattens it when it prints.
describe('a plan label must be one line (K1)', () => {
  const NL = String.fromCharCode(10)
  const bad = `Team${NL}MSG${NL}touch PWNED`
  beforeEach(() => {
    if (existsSync(CLAUDE_PLANS_PATH)) rmSync(CLAUDE_PLANS_PATH)
  })

  it('POST: 400, nothing written, the label not echoed', async () => {
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans', plan({ id: 'team', label: bad }))
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(400)
    expect(String(out.body.error)).toContain('single line')
    expect(JSON.stringify(out.body)).not.toContain('PWNED')
    expect(existsSync(CLAUDE_PLANS_PATH)).toBe(false)
  })
  it.each([String.fromCharCode(13), String.fromCharCode(9), String.fromCharCode(27), String.fromCharCode(0x2028)])('POST: refuses a label with %j', async (c) => {
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans', plan({ id: 'team', label: `a${c}b` }))
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(400)
  })
  it('PUT: 400, the stored plan unchanged', async () => {
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ id: 'team', label: 'Team' })).ctx)
    const before = readFileSync(CLAUDE_PLANS_PATH, 'utf-8')
    const { ctx, out } = fakeCtx('PUT', '/api/claude-plans/team', plan({ id: 'team', label: bad }))
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(400)
    expect(JSON.stringify(out.body)).not.toContain('PWNED')
    expect(readFileSync(CLAUDE_PLANS_PATH, 'utf-8')).toBe(before)
  })
  it('an ordinary label (accents, dash, emoji) is accepted', async () => {
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans', plan({ id: 'team', label: 'Céges csomag — 2 🚀' }))
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(201)
  })
  it('a label already on disk with a line break is still read (not dropped); only the print flattens it', () => {
    mkdirSync(dirname(CLAUDE_PLANS_PATH), { recursive: true })
    writeFileSync(CLAUDE_PLANS_PATH, JSON.stringify([{ id: 'team', label: bad, configDir: '/opt/claude-team', planType: 'team', channelsAllowed: true }]))
    expect(readClaudePlans().map((p) => p.label)).toEqual([bad])
  })
})
