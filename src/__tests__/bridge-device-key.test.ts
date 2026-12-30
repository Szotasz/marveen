import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'

// BRIDGEINSTKEY1020: the remote installer pairs its Bridge on the server
// (remote-enroll) and backfills the bundle credential later over SSH. Both
// paths handed out the SHARED dashboard token, so an installer-paired device
// was missing from the device-key list and could not be revoked from the
// dashboard. Contract under test:
//   - `remote-enroll --device-key` puts THIS device's own key into the bundle,
//     never the shared token, bound to the key line's install id;
//   - `bridge-device-key --install-id` issues the same key, only for a device
//     whose authorized_keys line exists;
//   - both go through mintBridgeDeviceKey, the dashboard pairing's own mint:
//     replace-by-id, listed, revocable;
//   - the default (no flag) keeps the shared-token behavior byte for byte.
//
// The CLIs open the install's real store/claudeclaw.db, so the device-key
// paths are driven in-process against ':memory:' (their openDb seam); only
// argv refusals that exit BEFORE any database or ~/.ssh access run as a
// subprocess.

import { getDb, initDatabase } from '../db.js'
import {
  chooseBundleToken,
  checkDeviceKeyRequest,
  defaultDeviceName,
  devicePairedNotice,
  pairingUnfinishedNotice,
  printThenNotify,
  withCredential,
  DEVICE_KEY_BEGIN,
  DEVICE_KEY_END,
} from '../bridge-device-key.js'
import {
  mintBridgeDeviceKey,
  findDeviceKeyByInstallId,
  listDeviceKeys,
  resolveDeviceKey,
  revokeDeviceKey,
  _clearDeviceKeyCacheForTest,
} from '../web/auth-device-keys.js'
import { buildRestrictedLine, decodeBundle, validatePublicKeyLine } from '../remote-enroll-core.js'
import type { BundleTokenChoice, BundleTokenMode, failThenNotify, PairedDevice } from '../bridge-device-key.js'
import type { OwnerNoticeOutcome } from '../notify.js'

// The CLIs live in scripts/, outside tsconfig's rootDir, so they are loaded
// dynamically (a static import would pull them into `npm run build`), the same
// way enroll-port-follows-web-port.test.ts reaches remote-access-enroll.ts.
interface EnrollCli {
  parseArgs: (argv: string[]) => { tokenMode: BundleTokenMode; name?: string; keyLine?: string }
  runEnroll: (
    args: ReturnType<EnrollCli['parseArgs']>,
    deps: { sshDir: string; obtainHostKey: () => { body: string; source: string } | null; openDb?: () => void },
  ) => Promise<{ ok: true; encoded: string; device: PairedDevice } | { ok: false; reason: string; device?: Pick<PairedDevice, 'installId' | 'name'> }>
  reportEnroll: (outcome: Awaited<ReturnType<EnrollCli['runEnroll']>>, deps: Parameters<typeof failThenNotify>[2]) => Promise<number>
  bundleCredential: (
    args: { tokenMode: BundleTokenMode; name?: string },
    installId: string,
    action: string,
    openDb?: () => void,
  ) => BundleTokenChoice
}
type IssueResult =
  | { ok: true; installId: string; name: string; key: string; replaced: boolean }
  | { ok: false; reason: string; device?: { installId: string; name: string } }
interface IssueCli {
  parseArgs: (argv: string[]) => { installId?: string; name?: string; local?: boolean }
  issueDeviceKey: (args: { installId?: string; name?: string; local?: boolean }, authorizedKeys: string | null, openDb?: () => void) => IssueResult
}

const ROOT = join(__dirname, '..', '..')
let parseEnrollArgs: EnrollCli['parseArgs']
let bundleCredential: EnrollCli['bundleCredential']
let runEnroll: EnrollCli['runEnroll']
let reportEnroll: EnrollCli['reportEnroll']
let parseIssueArgs: IssueCli['parseArgs']
let issueDeviceKey: IssueCli['issueDeviceKey']
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx')
const SHARED = 's'.repeat(64)
const noDb = () => {}

function keyLine(installId: string = randomUUID()): { line: string; installId: string } {
  const type = Buffer.from('ssh-ed25519', 'utf8')
  const blob = Buffer.concat([
    Buffer.from([0, 0, 0, type.length]), type,
    Buffer.from([0, 0, 0, 32]), randomBytes(32),
  ])
  return { line: `ssh-ed25519 ${blob.toString('base64')} marveen-remote:${installId}`, installId }
}

function enrolledAuthorizedKeys(installId: string): string {
  const other = keyLine()
  return [
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOperatorOwnKeyxxxxxxxxxxxxxxxxxxxxxxxxxx operator@laptop',
    buildRestrictedLine(validatePublicKeyLine(keyLine(installId).line)),
    buildRestrictedLine(validatePublicKeyLine(other.line)),
    '',
  ].join('\n')
}

beforeAll(async () => {
  process.env.NODE_ENV = 'test'
  initDatabase(':memory:')
  const enroll = (await import(join(ROOT, 'scripts', 'remote-access-enroll.ts'))) as EnrollCli
  const issue = (await import(join(ROOT, 'scripts', 'bridge-device-key.ts'))) as IssueCli
  parseEnrollArgs = enroll.parseArgs
  bundleCredential = enroll.bundleCredential
  runEnroll = enroll.runEnroll
  reportEnroll = enroll.reportEnroll
  parseIssueArgs = issue.parseArgs
  issueDeviceKey = issue.issueDeviceKey
})

let savedToken: string | undefined
beforeEach(() => {
  savedToken = process.env.DASHBOARD_TOKEN
  process.env.DASHBOARD_TOKEN = SHARED
})
afterEach(() => {
  if (savedToken === undefined) delete process.env.DASHBOARD_TOKEN
  else process.env.DASHBOARD_TOKEN = savedToken
})

describe('remote-enroll --device-key: the bundle carries the device key, not the shared token', () => {
  it('argv maps to the token mode; the default stays the shared token', () => {
    const { line } = keyLine()
    expect(parseEnrollArgs([line]).tokenMode).toBe('shared')
    expect(parseEnrollArgs(['--no-dashboard-token', line]).tokenMode).toBe('none')
    expect(parseEnrollArgs(['--device-key', line]).tokenMode).toBe('device')
    expect(parseEnrollArgs(['--device-key', '--name', 'Nova MacBook', line])).toMatchObject({ tokenMode: 'device', name: 'Nova MacBook' })
  })

  it('mints a listed, revocable key bound to the install id, and never hands out the shared token', () => {
    const { installId } = keyLine()
    const choice = bundleCredential({ tokenMode: 'device', name: 'Nova MacBook' }, installId, 'added', noDb)
    expect(choice.ok && choice.source).toBe('device')
    if (!choice.ok || choice.source !== 'device') throw new Error('unreachable')
    expect(choice.token).not.toBe(SHARED)
    expect(choice.replaced).toBe(false)

    const row = findDeviceKeyByInstallId(installId)
    expect(row).toMatchObject({ id: choice.deviceKeyId, name: 'Nova MacBook', installId })
    expect(listDeviceKeys().some((k) => k.installId === installId)).toBe(true)

    // It authenticates as that device after a process restart (DB rehydrate)...
    _clearDeviceKeyCacheForTest()
    expect(resolveDeviceKey(choice.token)).toMatchObject({ id: choice.deviceKeyId })
    // ...and the dashboard's revoke kills it.
    expect(revokeDeviceKey(choice.deviceKeyId)).toBe(true)
    expect(resolveDeviceKey(choice.token)).toBeNull()
  })

  it('re-enrolling the same device replaces its key instead of adding a second one', () => {
    const { installId } = keyLine()
    const first = bundleCredential({ tokenMode: 'device' }, installId, 'added', noDb)
    const second = bundleCredential({ tokenMode: 'device' }, installId, 'replaced', noDb)
    if (!first.ok || first.source !== 'device' || !second.ok || second.source !== 'device') throw new Error('expected device keys')
    expect(second.replaced).toBe(true)
    expect(resolveDeviceKey(first.token)).toBeNull()
    expect(resolveDeviceKey(second.token)).not.toBeNull()
    expect(listDeviceKeys().filter((k) => k.installId === installId)).toHaveLength(1)
    expect(findDeviceKeyByInstallId(installId)?.name).toBe(defaultDeviceName(installId))
  })

  it('the device mode never even reads the shared token', () => {
    const readSharedToken = vi.fn(() => SHARED)
    const { installId } = keyLine()
    const choice = chooseBundleToken('device', {
      readSharedToken,
      mintDeviceKey: () => mintBridgeDeviceKey('probe', installId),
    })
    expect(readSharedToken).not.toHaveBeenCalled()
    expect(choice.ok && choice.source).toBe('device')
  })

  it('without the flag the shared-token behavior is unchanged (and nothing is minted)', () => {
    const { installId } = keyLine()
    expect(bundleCredential({ tokenMode: 'shared' }, installId, 'added', noDb)).toEqual({ ok: true, source: 'shared', token: SHARED })
    expect(bundleCredential({ tokenMode: 'none' }, installId, 'added', noDb)).toEqual({ ok: true, source: 'none' })
    delete process.env.DASHBOARD_TOKEN
    const missing = chooseBundleToken('shared', { readSharedToken: () => null, mintDeviceKey: () => { throw new Error('must not mint') } })
    expect(missing.ok).toBe(false)
    expect(findDeviceKeyByInstallId(installId)).toBeNull()
  })

  it('refuses contradictory flags before touching ~/.ssh or the database', () => {
    const { line } = keyLine()
    for (const [argv, msg] of [
      [['--device-key', '--no-dashboard-token', line], 'mutually exclusive'],
      [['--name', 'X', line], '--name only applies with --device-key'],
      [['--device-key', '--name', 'bad/name', line], '--name must be'],
    ] as const) {
      let stderr = ''
      let status = 0
      try {
        execFileSync(TSX, [join(ROOT, 'scripts', 'remote-access-enroll.ts'), ...argv], { encoding: 'utf-8', timeout: 30_000, stdio: 'pipe' })
      } catch (err) {
        const e = err as { status: number; stderr: string }
        status = e.status
        stderr = e.stderr
      }
      expect(status).toBe(1)
      expect(stderr).toContain(msg)
    }
  })
})

const HOST_KEY_B64 = Buffer.concat([
  Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519', 'utf8'),
  Buffer.from([0, 0, 0, 32]), randomBytes(32),
]).toString('base64')

describe('remote-enroll end to end: the bundle that leaves the CLI carries the right credential', () => {
  // Dani's review mutant on #2083: `readDashboardToken() ?? choice.token` at the
  // step that writes the choice into the bundle stayed green while the real CLI
  // shipped the SHARED token with --device-key. runEnroll is that real chain
  // (authorized_keys write, host key, choice, bundle); only argv and stdout stay
  // in main(). DASHBOARD_TOKEN is set (beforeEach), so any shared-token leak
  // into a --device-key bundle is visible here.
  let sshDir: string
  beforeEach(() => { sshDir = mkdtempSync(join(tmpdir(), 'bik-enroll-ssh-')) })
  afterEach(() => { rmSync(sshDir, { recursive: true, force: true }) })
  const deps = () => ({ sshDir, obtainHostKey: () => ({ body: HOST_KEY_B64, source: 'test' }), openDb: noDb })

  it('--device-key: the decoded bundle holds the minted device key, never the shared token', async () => {
    const { line, installId } = keyLine()
    const out = await runEnroll(parseEnrollArgs(['--device-key', '--name', 'Nova MacBook', line]), deps())
    if (!out.ok) throw new Error(out.reason)
    const token = decodeBundle(out.encoded).dashboardToken
    expect(token).toBeDefined()
    expect(token).not.toBe(SHARED)
    const row = findDeviceKeyByInstallId(installId)
    expect(row).toMatchObject({ name: 'Nova MacBook', installId })
    expect(resolveDeviceKey(token!)).toMatchObject({ id: row!.id })
    expect(readFileSync(join(sshDir, 'authorized_keys'), 'utf8')).toContain(`marveen-remote:${installId}`)
  })

  it('without the flag the bundle still carries the shared token, and nothing is minted', async () => {
    const { line, installId } = keyLine()
    const out = await runEnroll(parseEnrollArgs([line]), deps())
    if (!out.ok) throw new Error(out.reason)
    expect(decodeBundle(out.encoded).dashboardToken).toBe(SHARED)
    expect(findDeviceKeyByInstallId(installId)).toBeNull()
  })

  it('--no-dashboard-token: no credential in the bundle', async () => {
    const { line } = keyLine()
    const out = await runEnroll(parseEnrollArgs(['--no-dashboard-token', line]), deps())
    if (!out.ok) throw new Error(out.reason)
    expect(decodeBundle(out.encoded).dashboardToken).toBeUndefined()
  })

  it('withCredential writes exactly the chosen token and drops any stale one', () => {
    const base = { host: 'h', dashboardToken: SHARED }
    expect(withCredential(base, { ok: true, source: 'device', token: 'mvk_x', deviceKeyId: 1, replaced: false }).dashboardToken).toBe('mvk_x')
    expect(withCredential(base, { ok: true, source: 'shared', token: 'tok' }).dashboardToken).toBe('tok')
    expect('dashboardToken' in withCredential(base, { ok: true, source: 'none' })).toBe(false)
  })
})

describe('bridge-device-key: the installer backfill issues the device key, not the shared token', () => {
  it('issues a key only for an enrolled device, through the shared mint', () => {
    const { installId } = keyLine()
    const issued = issueDeviceKey({ installId, name: 'Nova MacBook' }, enrolledAuthorizedKeys(installId), noDb)
    if (!issued.ok) throw new Error(issued.reason)
    expect(issued.key).not.toBe(SHARED)
    expect(findDeviceKeyByInstallId(installId)).toMatchObject({ name: 'Nova MacBook', installId })
    expect(resolveDeviceKey(issued.key)).not.toBeNull()

    const again = issueDeviceKey({ installId }, enrolledAuthorizedKeys(installId), noDb)
    if (!again.ok) throw new Error(again.reason)
    expect(again.replaced).toBe(true)
    expect(resolveDeviceKey(issued.key)).toBeNull()
  })

  it('refuses an unknown or malformed install id and a bad name, and never opens the database then', () => {
    const { installId } = keyLine()
    const openDb = vi.fn()
    expect(issueDeviceKey({ installId }, enrolledAuthorizedKeys(randomUUID()), openDb)).toMatchObject({ ok: false })
    expect(issueDeviceKey({ installId }, null, openDb)).toMatchObject({ ok: false })
    expect(issueDeviceKey({ installId: 'not-a-uuid' }, enrolledAuthorizedKeys(installId), openDb)).toMatchObject({ ok: false })
    expect(issueDeviceKey({ installId, name: 'x'.repeat(65) }, enrolledAuthorizedKeys(installId), openDb)).toMatchObject({ ok: false })
    expect(openDb).not.toHaveBeenCalled()
    expect(findDeviceKeyByInstallId(installId)).toBeNull()
  })

  it('an id that appears only inside ANOTHER line does not count as enrolled', () => {
    const { installId } = keyLine()
    const lookalike = `ssh-ed25519 AAAA operator note marveen-remote:${installId}-old\n`
    expect(checkDeviceKeyRequest(installId, undefined, lookalike).ok).toBe(false)
  })

  it('parses its argv', () => {
    const id = randomUUID()
    expect(parseIssueArgs(['--install-id', id, '--name', 'Nova'])).toEqual({ installId: id, name: 'Nova' })
  })

  it('a refused request exits 1 with no key on stdout (subprocess, sandboxed ~/.ssh)', () => {
    const sshDir = mkdtempSync(join(tmpdir(), 'bik-ssh-'))
    try {
      writeFileSync(join(sshDir, 'authorized_keys'), enrolledAuthorizedKeys(randomUUID()), { mode: 0o600 })
      let out = ''
      let status = 0
      let stderr = ''
      try {
        out = execFileSync(TSX, [join(ROOT, 'scripts', 'bridge-device-key.ts'), '--install-id', randomUUID()], {
          encoding: 'utf-8', timeout: 30_000, stdio: 'pipe', env: { ...process.env, MARVEEN_SSH_DIR: sshDir },
        })
      } catch (err) {
        const e = err as { status: number; stdout: string; stderr: string }
        status = e.status
        out = e.stdout
        stderr = e.stderr
      }
      expect(status).toBe(1)
      expect(stderr).toContain('no enrolled Bridge device')
      expect(out).not.toContain(DEVICE_KEY_BEGIN)
      expect(out).not.toContain(DEVICE_KEY_END)
    } finally {
      rmSync(sshDir, { recursive: true, force: true })
    }
  })
})

describe('bridge-local-key: the Bridge on this same machine gets its own key without an SSH line', () => {
  it('issues a listed key whose name and mark say it is local, and a repeated request replaces it', () => {
    const installId = randomUUID()
    const issued = issueDeviceKey({ installId, local: true }, null, noDb)
    if (!issued.ok) throw new Error(issued.reason)
    expect(issued.key).not.toBe(SHARED)
    expect(findDeviceKeyByInstallId(installId)).toMatchObject({ name: `Bridge ${installId.slice(0, 8)} - local`, local: true, scope: 'full' })
    expect(resolveDeviceKey(issued.key)).not.toBeNull()

    const again = issueDeviceKey({ installId, local: true }, null, noDb)
    if (!again.ok) throw new Error(again.reason)
    expect(again.replaced).toBe(true)
    expect(resolveDeviceKey(issued.key)).toBeNull()
    expect(resolveDeviceKey(again.key)).not.toBeNull()
    expect(listDeviceKeys().filter((k) => k.installId === installId)).toHaveLength(1)
  })

  it('a revoked local key no longer opens the dashboard', () => {
    const installId = randomUUID()
    const issued = issueDeviceKey({ installId, local: true }, null, noDb)
    if (!issued.ok) throw new Error(issued.reason)
    revokeDeviceKey(findDeviceKeyByInstallId(installId)!.id)
    expect(resolveDeviceKey(issued.key)).toBeNull()
  })

  it('refuses a malformed id and a chosen name, and never opens the database then', () => {
    const openDb = vi.fn()
    expect(issueDeviceKey({ installId: 'not-a-uuid', local: true }, null, openDb)).toMatchObject({ ok: false })
    expect(issueDeviceKey({ local: true }, null, openDb)).toMatchObject({ ok: false })
    expect(issueDeviceKey({ installId: randomUUID(), name: 'Nova', local: true }, null, openDb)).toMatchObject({ ok: false })
    expect(openDb).not.toHaveBeenCalled()
  })

  it('without --local the SSH line is still required, and its key is not marked local', () => {
    const installId = randomUUID()
    expect(issueDeviceKey({ installId }, null, noDb)).toMatchObject({ ok: false })
    expect(issueDeviceKey({ installId }, enrolledAuthorizedKeys(installId), noDb)).toMatchObject({ ok: true })
    expect(findDeviceKeyByInstallId(installId)).toMatchObject({ local: false })
  })

  it('the package script is the same command with --local', () => {
    const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
    expect(scripts['bridge-local-key']).toBe(`${scripts['bridge-device-key']} --local`)
    const id = randomUUID()
    expect(parseIssueArgs(['--local', '--install-id', id])).toEqual({ installId: id, local: true })
  })
})

describe('the owner is told when a command on the server pairs a device', () => {
  const installId = randomUUID()
  const device: PairedDevice = { installId, name: 'Nova MacBook', again: false, ownKey: true }
  const block = `${DEVICE_KEY_BEGIN}\nmvk_secret\n${DEVICE_KEY_END}\n`
  const run = async (notify: (text: string) => Promise<OwnerNoticeOutcome>) => {
    const events: string[] = []
    await printThenNotify(block, device, {
      write: (text) => { events.push(text) },
      notify: async (text) => { events.push('notify'); return notify(text) },
    })
    return events
  }

  it('prints the key block first, then sends, then says what became of the notice', async () => {
    for (const outcome of ['sent', 'queued', 'none'] as const) {
      expect(await run(async () => outcome)).toEqual([block, 'notify', `MARVEEN_OWNER_NOTICE=${outcome}\n`])
    }
  })

  it('when the send fails, the key still arrives and the last line says none', async () => {
    expect(await run(async () => { throw new Error('provider down') })).toEqual([block, 'notify', 'MARVEEN_OWNER_NOTICE=none\n'])
  })

  it('names the device and the way to revoke it, and never carries the key', async () => {
    const notify = vi.fn(async (_text: string) => 'sent' as const)
    await printThenNotify(block, device, { write: () => {}, notify, lang: 'hu' })
    const text = notify.mock.calls[0]![0]
    expect(text).toContain('"Nova MacBook" (új eszköz)')
    expect(text).toContain('Biztonság fülön')
    expect(text).not.toContain('mvk_secret')
    expect(devicePairedNotice({ ...device, again: true })).toContain('(újrapárosítás)')
  })

  it('a device without a key of its own is not in the list: the notice names its authorized_keys line instead', () => {
    const text = devicePairedNotice({ ...device, ownKey: false })
    expect(text).toContain(`marveen-remote:${installId}`)
    expect(text).not.toContain('vond vissza a Biztonság fülön')
  })

  it('remote-enroll reports the device it paired, with and without its own key', async () => {
    const sshDir = mkdtempSync(join(tmpdir(), 'bik-notice-ssh-'))
    try {
      const deps = { sshDir, obtainHostKey: () => ({ body: HOST_KEY_B64, source: 'test' }), openDb: noDb }
      const { line, installId: id } = keyLine()
      expect(await runEnroll(parseEnrollArgs([line]), deps)).toMatchObject({ device: { installId: id, name: defaultDeviceName(id), again: false, ownKey: false } })
      expect(await runEnroll(parseEnrollArgs(['--device-key', '--name', 'Nova', line]), deps)).toMatchObject({ device: { installId: id, name: 'Nova', again: true, ownKey: true } })
    } finally {
      rmSync(sshDir, { recursive: true, force: true })
    }
  })

  describe('and when the command fails after the device got its access', () => {
    let sshDir: string
    beforeEach(() => { sshDir = mkdtempSync(join(tmpdir(), 'bik-unfinished-ssh-')) })
    afterEach(() => {
      getDb().exec('DROP TRIGGER IF EXISTS test_audit_down')
      rmSync(sshDir, { recursive: true, force: true })
    })
    const deps = (hostKey = true) => ({ sshDir, obtainHostKey: () => (hostKey ? { body: HOST_KEY_B64, source: 'test' } : null), openDb: noDb })
    const auditDown = () => getDb().exec("CREATE TRIGGER test_audit_down BEFORE INSERT ON config_change_log BEGIN SELECT RAISE(ABORT, 'audit down'); END")
    const hasLine = (id: string) => existsSync(join(sshDir, 'authorized_keys')) && readFileSync(join(sshDir, 'authorized_keys'), 'utf8').includes(`marveen-remote:${id}`)
    const report = async (outcome: Awaited<ReturnType<EnrollCli['runEnroll']>>, notify?: () => Promise<OwnerNoticeOutcome>) => {
      const events: string[] = []
      const told: string[] = []
      const code = await reportEnroll(outcome, {
        write: (t) => { events.push(`out ${t}`) },
        writeErr: (t) => { events.push(`err ${t}`) },
        notify: async (t) => { events.push('notify'); told.push(t); return notify ? notify() : 'queued' },
        lang: 'hu',
      })
      return { code, events, told }
    }

    it('no host key: the SSH line stands, so the owner hears of it once; the reason comes first and the exit code is 1', async () => {
      const { line, installId: id } = keyLine()
      const out = await runEnroll(parseEnrollArgs(['--device-key', '--name', 'Nova', line]), deps(false))
      expect(out).toMatchObject({ ok: false, device: { installId: id, name: 'Nova' } })
      expect(hasLine(id)).toBe(true)
      const { code, events, told } = await report(out)
      expect(code).toBe(1)
      expect(events).toEqual([expect.stringMatching(/^err error: could not obtain this machine's ssh-ed25519 host key/), 'notify', 'out MARVEEN_OWNER_NOTICE=queued\n'])
      expect(told).toEqual([pairingUnfinishedNotice({ installId: id, name: 'Nova' })])
    })

    it('an error after the key was minted: the key is valid, so the owner hears of it, without the key', async () => {
      const { line, installId: id } = keyLine()
      auditDown()
      const out = await runEnroll(parseEnrollArgs(['--device-key', '--name', 'Nova', line]), deps())
      expect(out).toEqual({ ok: false, reason: 'audit down', device: { installId: id, name: 'Nova' } })
      expect(findDeviceKeyByInstallId(id)).toMatchObject({ name: 'Nova' })
      const { code, events, told } = await report(out)
      expect([code, events[0], told.length]).toEqual([1, 'err error: audit down\n', 1])
      expect(events.join('') + told.join('')).not.toContain('mvk_')
    })

    // The notice says "start the pairing again", then "revoke the one marked never used": both have to be true.
    it('starting again: a new key line leaves the unfinished device in the list, never used; the same one replaces it', async () => {
      const { line, installId: id } = keyLine()
      auditDown()
      expect(await runEnroll(parseEnrollArgs(['--device-key', '--name', 'Nova', line]), deps())).toMatchObject({ ok: false })
      const unfinished = findDeviceKeyByInstallId(id)!
      getDb().exec('DROP TRIGGER test_audit_down')
      const pairAndConnect = async (keyLineArg: string) => {
        const out = await runEnroll(parseEnrollArgs(['--device-key', '--name', 'Nova', keyLineArg]), deps())
        if (!out.ok) throw new Error(out.reason)
        expect(findDeviceKeyByInstallId(out.device.installId)!.lastUsedAt, 'pairing alone does not use the key').toBeNull()
        expect(resolveDeviceKey(decodeBundle(out.encoded).dashboardToken!)).not.toBeNull()
        return out.device
      }

      const other = keyLine()
      expect(await pairAndConnect(other.line)).toMatchObject({ installId: other.installId, again: false })
      expect(findDeviceKeyByInstallId(other.installId)!.lastUsedAt).not.toBeNull()
      expect(findDeviceKeyByInstallId(id)).toMatchObject({ id: unfinished.id, lastUsedAt: null })
      expect([hasLine(id), hasLine(other.installId)]).toEqual([true, true])

      expect(await pairAndConnect(line)).toMatchObject({ installId: id, again: true })
      expect(readFileSync(join(sshDir, 'authorized_keys'), 'utf8').split(`marveen-remote:${id}`)).toHaveLength(2)
      const now = listDeviceKeys().filter((k) => k.installId === id)
      expect(now).toHaveLength(1)
      expect(now[0]!.id).not.toBe(unfinished.id)
      expect(now[0]!.lastUsedAt).not.toBeNull()
    })

    it('bridge-device-key: the same after its key was minted; a refused request names no device', () => {
      const id = randomUUID()
      expect(issueDeviceKey({ installId: id }, null, noDb)).not.toHaveProperty('device')
      auditDown()
      expect(issueDeviceKey({ installId: id, name: 'Nova' }, enrolledAuthorizedKeys(id), noDb)).toEqual({ ok: false, reason: 'audit down', device: { installId: id, name: 'Nova' } })
      expect(findDeviceKeyByInstallId(id)).toMatchObject({ name: 'Nova' })
    })

    it('a notice that fails hides neither the reason nor the exit code', async () => {
      const { line } = keyLine()
      const { code, events } = await report(await runEnroll(parseEnrollArgs([line]), deps(false)), async () => { throw new Error('provider down') })
      expect(code).toBe(1)
      expect(events[0]).toMatch(/^err error: could not obtain/)
      expect(events.slice(1)).toEqual(['notify', 'out MARVEEN_OWNER_NOTICE=none\n'])
    })

    it('an error before the SSH line gave no access: no notice, only the reason and the exit code', async () => {
      const out = await runEnroll(parseEnrollArgs(['ssh-ed25519 not-a-key']), deps())
      expect(out.ok).toBe(false)
      expect(out).not.toHaveProperty('device')
      expect(existsSync(join(sshDir, 'authorized_keys'))).toBe(false)
      const { code, events } = await report(out)
      expect([code, events.length]).toEqual([1, 1])
      expect(events[0]).toMatch(/^err error: /)
    })

    it('a pairing that succeeds tells the owner once, and the exit code is 0', async () => {
      const { line, installId: id } = keyLine()
      const { code, events, told } = await report(await runEnroll(parseEnrollArgs(['--device-key', line]), deps()))
      expect(code).toBe(0)
      expect(events[0]).toMatch(/^out ----- BEGIN CONNECTION BUNDLE -----\n/)
      expect(events.slice(1)).toEqual(['notify', 'out MARVEEN_OWNER_NOTICE=queued\n'])
      expect(told).toEqual([devicePairedNotice({ installId: id, name: defaultDeviceName(id), again: false, ownKey: true })])
    })

    it('the real command exits with 1 and prints no notice line when it fails before the SSH line', () => {
      const r = spawnSync(TSX, [join(ROOT, 'scripts', 'remote-access-enroll.ts'), 'ssh-ed25519 not-a-key'], { encoding: 'utf-8', timeout: 30_000, env: { ...process.env, MARVEEN_SSH_DIR: sshDir } })
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('error: ')
      expect(r.stdout).not.toContain('MARVEEN_OWNER_NOTICE')
    })
  })

  it('the texts name the device and both ways to take the access away, in both languages', () => {
    for (const lang of ['hu', 'en'] as const) {
      const text = pairingUnfinishedNotice(device, lang)
      for (const part of ['"Nova MacBook"', `marveen-remote:${installId}`, '~/.ssh/authorized_keys', lang === 'hu' ? 'Biztonság fülön' : 'Security tab']) expect(text).toContain(part)
      expect(text).not.toContain('\u2014')
    }
    expect(devicePairedNotice(device, 'en')).toContain('"Nova MacBook" (new device)')
    expect(devicePairedNotice({ ...device, ownKey: false }, 'en')).toContain(`marveen-remote:${installId}`)
    // The owner reads this on a phone: the file is on the machine that runs Marveen, not on theirs.
    for (const notice of [pairingUnfinishedNotice, (d: typeof device, lang: 'hu' | 'en') => devicePairedNotice({ ...d, ownKey: false }, lang)]) {
      expect(notice(device, 'hu')).toContain('a Marveen gépén töröld az ~/.ssh/authorized_keys fájlból')
      expect(notice(device, 'en')).toContain('from ~/.ssh/authorized_keys on the machine that runs Marveen.')
    }
    // It quotes the device list's own words.
    for (const lang of ['hu', 'en'] as const) {
      const label = readFileSync(join(ROOT, 'web', 'lang', `${lang}.js`), 'utf8').match(/'auth\.devices\.never_used': +'([^']+)'/)?.[1]
      expect(label).toBeTruthy()
      expect(pairingUnfinishedNotice(device, lang)).toContain(`"${label}"`)
    }
  })

  it('both commands print their secret through printThenNotify only', () => {
    for (const file of ['bridge-device-key.ts', 'remote-access-enroll.ts']) {
      const src = readFileSync(join(ROOT, 'scripts', file), 'utf8')
      expect(src.match(/await printThenNotify\(/g), file).toHaveLength(1)
      // The one direct write left is the empty flush before the exit.
      expect(src.match(/process\.stdout\.write\((?!text\)|'', )/g), file).toBeNull()
    }
  })
})
