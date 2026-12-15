import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { logger } from '../logger.js'
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { extractServicePorts, restrictOptions, restrictOptionsWithServices, upgradeListenLimit } from '../remote-enroll-core.js'
import { decideListenLimit, readSshdVersionText, upgradeBridgeKeyLines, upgradeBridgeKeyLinesOnStart } from '../bridge-listen-limit.js'
import { getRecentConfigChanges, initDatabase } from '../db.js'
import { WEB_PORT } from '../config.js'
import { randomBytes, randomUUID } from 'node:crypto'
import { bridgeEnroll } from '../web/bridge-enroll.js'
import { updateEnrolledServicePorts } from '../remote-enroll-fs.js'

// The listen limit on the Bridge key lines, and the one-time rewrite of the
// lines written before it existed. Only lines this code wrote are touched, and
// only by adding the limit: never a port more or less, never someone else's line.

const ID = '0f81a9a2-08d6-4f4c-9a09-93e35ad27182'
const ID2 = '7c2f5a10-3b4d-4e6f-8a9b-0c1d2e3f4a5b'
const B64 = 'AAAAC3NzaC1lZDI1NTE5AAAAIFakefakefakefakefakefakefakefakefakefake'
const OLD = (port: number, id = ID) => `${restrictOptions(port, false)} ssh-ed25519 ${B64} marveen-remote:${id}`
const NEW = (port: number, id = ID) => `${restrictOptions(port)} ssh-ed25519 ${B64} marveen-remote:${id}`
const FOREIGN = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOwnerownerownerownerownerownerownerowner owner@laptop'
const SUPPORT =
  'restrict,command="/bin/sh /x/dispatch --key a",from="10.0.0.1",verify-required sk-ssh-ed25519@openssh.com AAAA marveen-support:x:a'

describe('upgradeListenLimit (pure)', () => {
  it('adds the limit to an old line and keeps every other line byte for byte', () => {
    const before = `${FOREIGN}\n${OLD(3420)}\n${SUPPORT}\n`
    const r = upgradeListenLimit(before)
    expect(r.upgraded).toEqual([ID])
    expect(r.skipped).toEqual([])
    expect(r.content).toBe(`${FOREIGN}\n${NEW(3420)}\n${SUPPORT}\n`)
  })

  it('leaves a line that already has the limit alone, and returns the very same content', () => {
    const before = `${FOREIGN}\n${NEW(3420)}\n`
    const r = upgradeListenLimit(before)
    expect(r.upgraded).toEqual([])
    expect(r.content).toBe(before)
  })

  it('never touches a foreign line, a support line, or a line whose comment is not ours', () => {
    const notOurs = [
      FOREIGN,
      SUPPORT,
      // Our options, someone else's comment.
      `${restrictOptions(3420, false)} ssh-ed25519 ${B64} me@laptop`,
      // Our prefix without a valid install id.
      `${restrictOptions(3420, false)} ssh-ed25519 ${B64} marveen-remote:not-a-uuid`,
      // Not our key type.
      `${restrictOptions(3420, false)} ssh-rsa ${B64} marveen-remote:${ID}`,
      // Our comment, but more than four fields (an option with a space in it).
      `restrict,port-forwarding,permitopen="127.0.0.1:3420",command="/bin/false x" ssh-ed25519 ${B64} marveen-remote:${ID}`,
    ]
    const before = notOurs.join('\n') + '\n'
    const r = upgradeListenLimit(before)
    expect(r.upgraded).toEqual([])
    expect(r.content).toBe(before)
  })

  it('leaves a hand-edited options field as it is and reports it: a rebuild could drop a restriction', () => {
    const handEdited = [
      // A restriction added by hand: rebuilding would drop from= and widen the line.
      `restrict,port-forwarding,permitopen="127.0.0.1:3420",command="/bin/false",from="10.0.0.5" ssh-ed25519 ${B64} marveen-remote:${ID}`,
      // Loosened by hand.
      `port-forwarding,permitopen="127.0.0.1:3420",command="/bin/false" ssh-ed25519 ${B64} marveen-remote:${ID2}`,
      // No permitopen left at all.
      `restrict,command="/bin/false" ssh-ed25519 ${B64} marveen-remote:${ID}`,
      // A repeated port: never written by the builder.
      `restrict,port-forwarding,permitopen="127.0.0.1:3420",permitopen="127.0.0.1:3420",command="/bin/false" ssh-ed25519 ${B64} marveen-remote:${ID2}`,
    ]
    const before = handEdited.join('\n') + '\n'
    const r = upgradeListenLimit(before)
    expect(r.upgraded).toEqual([])
    expect(r.skipped).toEqual([ID, ID2, ID, ID2])
    expect(r.content).toBe(before)
  })

  it('keeps the service ports and their order, and the line\'s own dashboard port', () => {
    // Written by the service-port route on a dashboard that ran on 3421 then.
    const old = `${restrictOptionsWithServices(3421, [4007, 8443], false)} ssh-ed25519 ${B64} marveen-remote:${ID}`
    const r = upgradeListenLimit(old + '\n')
    expect(r.upgraded).toEqual([ID])
    const options = r.content.split(' ')[0]
    expect(options).toBe(restrictOptionsWithServices(3421, [4007, 8443]))
    expect(extractServicePorts(options, 3421)).toEqual([4007, 8443])
    expect(options.match(/permitopen="127\.0\.0\.1:(\d+)"/g)).toEqual(
      ['3421', '4007', '8443'].map((p) => `permitopen="127.0.0.1:${p}"`),
    )
  })

  it('is idempotent: a second run changes nothing', () => {
    const before = `${OLD(3420)}\n${FOREIGN}\n${OLD(3420, ID2)}\n`
    const once = upgradeListenLimit(before)
    expect(once.upgraded).toEqual([ID, ID2])
    const twice = upgradeListenLimit(once.content)
    expect(twice.upgraded).toEqual([])
    expect(twice.content).toBe(once.content)
  })

  it('splits the way sshd does: a line it rejects (NBSP, VT or FF between fields) is not ours and stays dead', () => {
    for (const sep of ['\u00a0', '\v', '\f']) {
      const dead = `${restrictOptions(3420, false)}${sep}ssh-ed25519 ${B64} marveen-remote:${ID}`
      expect(upgradeListenLimit(`${dead}\n`)).toEqual({ content: `${dead}\n`, upgraded: [], skipped: [] })
    }
    // A leading NBSP glues onto the options field: the line is left as it is, and reported like a hand edit.
    const leading = `\u00a0${OLD(3420)}\n`
    expect(upgradeListenLimit(leading)).toEqual({ content: leading, upgraded: [], skipped: [ID] })
  })

  it('a tab between fields, leading blanks and a CRLF line end are what sshd accepts: such a line gets the limit', () => {
    const tabbed = `${restrictOptions(3420, false)}\tssh-ed25519\t${B64} marveen-remote:${ID}`
    const crlf = `${OLD(3421, ID2)}\r`
    const r = upgradeListenLimit(`${tabbed}\n${crlf}\n`)
    expect(r.upgraded).toEqual([ID, ID2])
    expect(r.content).toBe(`${NEW(3420)}\n${NEW(3421, ID2)}\n`)
    // Leading spaces and tabs are skipped by sshd too.
    expect(upgradeListenLimit(` \t${OLD(3420)}\n`)).toEqual({ content: `${NEW(3420)}\n`, upgraded: [ID], skipped: [] })
  })

  it('an empty file stays empty', () => {
    expect(upgradeListenLimit('')).toEqual({ content: '', upgraded: [], skipped: [] })
  })
})

describe('decideListenLimit (from what sshd -V printed)', () => {
  it('a current sshd gets the limit without a warning', () => {
    expect(decideListenLimit('OpenSSH_9.6p1 Ubuntu-3ubuntu13.20, OpenSSL 3.0.13 30 Jan 2024\n')).toEqual({
      listenLimit: true,
      warning: null,
    })
    expect(decideListenLimit('OpenSSH_7.8p1, OpenSSL 1.1.0h\n').listenLimit).toBe(true)
  })

  it('an sshd older than 7.8 keeps the old shape, with a warning (the usage text of -V, measured on 7.7)', () => {
    const d = decideListenLimit('unknown option -- V\nOpenSSH_7.7p1, LibreSSL 2.7.5\nusage: sshd [-46DdeiqTt] [-C connection_spec]\n')
    expect(d.listenLimit).toBe(false)
    expect(d.warning).toMatch(/7\.7 is older than 7\.8/)
  })

  it('an unknown version gets the strict line, with a warning', () => {
    for (const text of [null, '', 'dropbear v2022.83\n']) {
      const d = decideListenLimit(text)
      expect(d.listenLimit).toBe(true)
      expect(d.warning).toMatch(/could not read the sshd version/)
    }
  })
})

describe('readSshdVersionText (injected runner)', () => {
  const runner = (code: number | null, stdout: string, stderr: string) => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const run = async (file: string, args: readonly string[]) => {
      calls.push({ file, args })
      return { code, stdout, stderr }
    }
    return { run, calls }
  }

  it('runs /usr/sbin/sshd -V, and reads the version from stderr (where sshd -V writes it, measured on macOS)', async () => {
    const r = runner(0, '', 'OpenSSH_10.2p1, LibreSSL 3.3.6\n')
    const text = await readSshdVersionText(r.run)
    expect(r.calls).toEqual([{ file: '/usr/sbin/sshd', args: ['-V'] }])
    expect(decideListenLimit(text)).toEqual({ listenLimit: true, warning: null })
  })

  it('reads stdout too, and the usage text an older sshd prints with exit code 1', async () => {
    expect(decideListenLimit(await readSshdVersionText(runner(0, 'OpenSSH_9.6p1 Ubuntu-3ubuntu13\n', '').run))).toEqual({
      listenLimit: true,
      warning: null,
    })
    const old = await readSshdVersionText(runner(1, '', 'unknown option -- V\nOpenSSH_7.7p1, LibreSSL 2.7.5\nusage: sshd [-46DdeiqTt]\n').run)
    expect(decideListenLimit(old).listenLimit).toBe(false)
  })

  it('a program that could not run gives null (the unknown-version branch)', async () => {
    expect(await readSshdVersionText(runner(null, 'OpenSSH_7.7p1\n', '').run)).toBeNull()
  })
})

describe('the start-up rewrite on disk', () => {
  let dir: string
  const file = () => join(dir, 'authorized_keys')
  const current = async () => 'OpenSSH_10.2p1, LibreSSL 3.3.6\n'
  const tooOld = async () => 'unknown option -- V\nOpenSSH_7.7p1, LibreSSL 2.7.5\n'

  beforeAll(() => {
    process.env.NODE_ENV = 'test'
    initDatabase(':memory:')
  })
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bridge-listen-limit-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('writes once, 0600, leaves no lock behind, and a second run does not write', async () => {
    writeFileSync(file(), `${FOREIGN}\n${OLD(3420)}\n`, { mode: 0o600 })
    const first = await upgradeBridgeKeyLines(dir)
    expect(first).toEqual({ upgraded: [ID], skipped: [], wrote: true, warnings: [] })
    expect(readFileSync(file(), 'utf8')).toBe(`${FOREIGN}\n${NEW(3420)}\n`)
    expect(statSync(file()).mode & 0o777).toBe(0o600)
    expect(existsSync(join(dir, 'authorized_keys.lock'))).toBe(false)
    const second = await upgradeBridgeKeyLines(dir)
    expect(second).toEqual({ upgraded: [], skipped: [], wrote: false, warnings: [] })
  })

  it('keeps a foreign line\'s bytes even when they are not UTF-8', async () => {
    const foreignBytes = Buffer.concat([Buffer.from('ssh-ed25519 AAAA caf'), Buffer.from([0xe9]), Buffer.from('@host\n')])
    writeFileSync(file(), Buffer.concat([foreignBytes, Buffer.from(`${OLD(3420)}\n`)]), { mode: 0o600 })
    await upgradeBridgeKeyLines(dir)
    const after = readFileSync(file())
    expect(after.subarray(0, foreignBytes.length).equals(foreignBytes)).toBe(true)
    expect(after.subarray(foreignBytes.length).toString('utf8')).toBe(`${NEW(3420)}\n`)
  })

  it('creates nothing when there is no authorized_keys', async () => {
    const r = await upgradeBridgeKeyLines(dir)
    expect(r.wrote).toBe(false)
    expect(existsSync(file())).toBe(false)
  })

  it('the start-up step writes a ledger row for the change and none for a run that changes nothing', async () => {
    writeFileSync(file(), `${OLD(3420)}\n${OLD(3421, ID2)}\n`, { mode: 0o600 })
    const rowsBefore = getRecentConfigChanges().filter((r) => r.key === 'security.bridge_listen_limit').length
    const r = await upgradeBridgeKeyLinesOnStart({ sshDir: dir, versionText: current })
    expect(r?.upgraded).toEqual([ID, ID2])
    const rows = getRecentConfigChanges().filter((row) => row.key === 'security.bridge_listen_limit')
    expect(rows.length).toBe(rowsBefore + 1)
    expect(rows[0].new_value).toBe(`listen limit added: ${ID},${ID2}`)
    await upgradeBridgeKeyLinesOnStart({ sshDir: dir, versionText: current })
    expect(getRecentConfigChanges().filter((row) => row.key === 'security.bridge_listen_limit').length).toBe(rowsBefore + 1)
  })

  it('a hand-edited line is left alone, and a warning says it did not get the limit', async () => {
    const hand = `restrict,port-forwarding,permitopen="127.0.0.1:3420",command="/bin/false",from="10.0.0.5" ssh-ed25519 ${B64} marveen-remote:${ID}`
    writeFileSync(file(), `${hand}\n`, { mode: 0o600 })
    const warn = vi.spyOn(logger, 'warn')
    try {
      const r = await upgradeBridgeKeyLinesOnStart({ sshDir: dir, versionText: current })
      expect(r).toEqual({ upgraded: [], skipped: [ID], wrote: false, warnings: [] })
      expect(readFileSync(file(), 'utf8')).toBe(`${hand}\n`)
      const call = warn.mock.calls.find((c) => typeof c[1] === 'string' && /NOT updated/.test(c[1]))
      expect(call?.[0]).toEqual({ installIds: [ID] })
      expect(call?.[1]).toMatch(/did not get the listen limit/)
    } finally {
      warn.mockRestore()
    }
  })

  it('a symlinked authorized_keys: the start-up step says in the log that the link became a regular file', async () => {
    const target = join(dir, 'real_keys')
    writeFileSync(target, `${OLD(3420)}\n`, { mode: 0o600 })
    symlinkSync(target, file())
    const warn = vi.spyOn(logger, 'warn')
    try {
      const r = await upgradeBridgeKeyLinesOnStart({ sshDir: dir, versionText: current })
      expect(r?.wrote).toBe(true)
      expect(r?.warnings.some((w) => /symbolic link/.test(w))).toBe(true)
      expect(lstatSync(file()).isSymbolicLink()).toBe(false)
      expect(readFileSync(target, 'utf8')).toBe(`${OLD(3420)}\n`)
      const logged = warn.mock.calls.map((c) => c[0]).filter((m): m is string => typeof m === 'string')
      expect(logged.some((m) => /Bridge key line upgrade: .*was a symbolic link; it is now a regular file/.test(m))).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it('on an sshd older than 7.8 the start-up step touches nothing', async () => {
    const before = `${OLD(3420)}\n`
    writeFileSync(file(), before, { mode: 0o600 })
    expect(await upgradeBridgeKeyLinesOnStart({ sshDir: dir, versionText: tooOld })).toBeNull()
    expect(readFileSync(file(), 'utf8')).toBe(before)
  })
})

describe('every writer of a Bridge line follows the sshd decision', () => {
  const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const current = async () => 'OpenSSH_10.2p1, LibreSSL 3.3.6\n'
  const tooOld = async () => 'unknown option -- V\nOpenSSH_7.6p1 Ubuntu-4ubuntu0.7, OpenSSL 1.0.2n  7 Dec 2017\n'
  let dir: string

  function edKey(): string {
    const type = Buffer.from('ssh-ed25519', 'utf8')
    return Buffer.concat([Buffer.from([0, 0, 0, type.length]), type, Buffer.from([0, 0, 0, 32]), randomBytes(32)]).toString('base64')
  }
  function keyLine(): { line: string; installId: string } {
    const installId = randomUUID()
    return { line: `ssh-ed25519 ${edKey()} marveen-remote:${installId}`, installId }
  }
  const lineOf = (installId: string) =>
    readFileSync(join(dir, 'authorized_keys'), 'utf8').split('\n').find((l) => l.endsWith(`marveen-remote:${installId}`)) ?? ''

  beforeAll(() => {
    process.env.NODE_ENV = 'test'
    initDatabase(':memory:')
  })
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bridge-listen-writers-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('dashboard pairing: the limit on a current sshd, the old shape and a warning on 7.6', async () => {
    const hostKey = edKey()
    const deps = (versionText: () => Promise<string | null>) => ({
      sshDir: dir,
      readFile: () => null,
      keyscan: async () => `127.0.0.1 ssh-ed25519 ${hostKey}`,
      sshdVersionText: versionText,
    })
    const a = keyLine()
    const strict = await bridgeEnroll({ keyLine: a.line, name: 'a' }, deps(current))
    expect(lineOf(a.installId).split(' ')[0]).toBe(restrictOptions(WEB_PORT))
    expect(strict.warnings).toEqual([])
    const b = keyLine()
    const old = await bridgeEnroll({ keyLine: b.line, name: 'b' }, deps(tooOld))
    expect(lineOf(b.installId).split(' ')[0]).toBe(restrictOptions(WEB_PORT, false))
    expect(old.warnings.some((w) => /7\.6 is older than 7\.8/.test(w))).toBe(true)
  })

  it('the CLI: the limit on a current sshd, the old shape and a warning on 7.6', async () => {
    const cli = (await import(join(ROOT, 'scripts', 'remote-access-enroll.ts'))) as {
      parseArgs: (argv: string[]) => unknown
      runEnroll: (args: unknown, deps: Record<string, unknown>) => Promise<{ ok: boolean; reason?: string }>
    }
    const hostKey = edKey()
    for (const [versionText, limited] of [[current, true], [tooOld, false]] as const) {
      const notes: string[] = []
      const k = keyLine()
      const out = await cli.runEnroll(cli.parseArgs(['--no-dashboard-token', k.line]), {
        sshDir: dir,
        obtainHostKey: () => ({ body: hostKey, source: 'test' }),
        note: (l: string) => notes.push(l),
        sshdVersionText: versionText,
      })
      expect(out.ok).toBe(true)
      expect(lineOf(k.installId).includes('permitlisten="127.0.0.1:1"')).toBe(limited)
      expect(notes.some((n) => /older than 7\.8/.test(n))).toBe(!limited)
    }
  })

  it('the service-port rewrite carries the limit unless told the sshd is too old', async () => {
    writeFileSync(join(dir, 'authorized_keys'), `${OLD(3420)}\n`, { mode: 0o600 })
    await updateEnrolledServicePorts({ sshDir: dir, installId: ID, webPort: 3420, ports: [4007] })
    expect(lineOf(ID).split(' ')[0]).toBe(restrictOptionsWithServices(3420, [4007]))
    await updateEnrolledServicePorts({ sshDir: dir, installId: ID, webPort: 3420, ports: [4007], listenLimit: false })
    expect(lineOf(ID).split(' ')[0]).toBe(restrictOptionsWithServices(3420, [4007], false))
  })

  it('the route asks sshd, and the start-up step runs only with the background services (source pins)', () => {
    const route = readFileSync(join(ROOT, 'src', 'web', 'routes', 'bridge-service-ports.ts'), 'utf8')
    expect(route).toMatch(/const listen = await bridgeListenLimit\(\)/)
    expect(route).toMatch(/listenLimit: listen\.listenLimit,/)
    const web = readFileSync(join(ROOT, 'src', 'web.ts'), 'utf8')
    expect(web).toMatch(/if \(!servicesOff\) void upgradeBridgeKeyLinesOnStart\(\)/)
  })
})
