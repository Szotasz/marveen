import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { accountNames, LOCK_GROUP_MARK, lockDropInPath, lockDropInText, lockGroupName, STREAMLOCAL_ASK_ADDRESSES, streamLocalStatus, streamLocalValue } from '../sshd-streamlocal-status.js'
import type { ProgramResult, SshdProbeDeps } from '../support-access-sshd-run.js'
import type { DirList, TextRead } from '../support-access-sshd-nonroot.js'

// BRIDGESSHDSTREAMLOCAL1207: the non-root answer behind update.sh's hint. Fake sshd and a fake file tree; the real
// sshd (8.9, 9.6) and a real listener are measured in a throwaway container (the card).

const MAIN = 'Include /etc/ssh/sshd_config.d/*.conf\nUsePAM yes\n'
const LISTENER = 'sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups'

interface World {
  platform?: string
  isRoot?: boolean
  name?: string
  /** the value sshd -T prints, per address; a missing address answers like the first */
  values?: Record<string, string | null>
  versionCode?: number | null
  keygenCode?: number
  /** -f /etc/ssh/sshd_config answers differently */
  namedDiffers?: boolean
  /** the drop-in folder cannot be listed */
  unlistable?: boolean
  /** the pidfile is older than the drop-in (no reload since) */
  reloadPending?: boolean
  /** no listener behind the pidfile */
  noListener?: boolean
  /** sshd -T fails */
  tFails?: boolean
  /** macOS: what netstat -an says (default: launchd's pair on port 22); null: netstat fails */
  netstat?: string | null
  /** macOS: launchctl print-disabled says something else than enabled */
  jobNotEnabled?: boolean
  /** macOS: a config file is writable by others */
  looseMode?: boolean
  /** the user's drop-in: the script's exact text, another text, or absent (default: another text) */
  dropIn?: 'exact' | 'other' | 'absent'
  /** macOS: this name of the account gets `yes`, whatever the others get */
  openName?: string
  /** macOS: this name leads to no account */
  strangerName?: string
  /** macOS: what dscl says about the account; null: dscl fails */
  account?: string | null
  /** macOS: keys of the group's record that differ from the script's; null: the key is not there */
  group?: Record<string, string | null>
}

function world(w: World) {
  const calls: { file: string; args: readonly string[] }[] = []
  const removed: string[] = []
  const t = (n: number) => BigInt(n) * 1_000_000_000n
  const files: Record<string, TextRead> = {
    '/etc/ssh/sshd_config': { kind: 'ok', text: MAIN, ctimeNs: t(10) },
    ...(w.dropIn === 'absent'
      ? {}
      : { [lockDropInPath('u')]: { kind: 'ok' as const, text: w.dropIn === 'exact' ? lockDropInText(w.platform === 'darwin' ? 'Group _marveen_sl_501' : 'User u') : 'Match User u\n', ctimeNs: t(20) } }),
    '/run/sshd.pid': w.noListener ? { kind: 'missing' } : { kind: 'ok', text: '42\n', ctimeNs: w.reloadPending ? t(15) : t(30) },
    '/proc/42/comm': { kind: 'ok', text: 'sshd\n', ctimeNs: t(1) },
    '/proc/42/cmdline': { kind: 'ok', text: LISTENER, ctimeNs: t(1) },
  }
  const dirs: Record<string, DirList> = {
    '/etc/ssh/sshd_config.d': w.unlistable ? { kind: 'unlistable' } : { kind: 'ok', names: ['00-marveen-streamlocal-u.conf'], ctimeNs: t(20) },
  }
  const answer = (addr: string): string => {
    const pick = (a: string) => (w.values !== undefined && a in w.values ? w.values[a] : undefined)
    const v = pick(addr) !== undefined ? pick(addr) : pick(STREAMLOCAL_ASK_ADDRESSES[0]) !== undefined ? pick(STREAMLOCAL_ASK_ADDRESSES[0]) : 'local'
    return ['port 22', ...(v === null ? [] : [`allowstreamlocalforwarding ${v}`]), 'pidfile /run/sshd.pid', ''].join('\n')
  }
  const run = async (file: string, args: readonly string[]): Promise<ProgramResult> => {
    calls.push({ file, args })
    if (file.endsWith('ssh-keygen')) return { code: w.keygenCode ?? 0, stdout: '', stderr: '' }
    if (args[0] === '-V') return { code: w.versionCode === undefined ? 0 : w.versionCode, stdout: '', stderr: 'OpenSSH_9.6p1' }
    if (w.tFails) return { code: 255, stdout: '', stderr: 'no' }
    const conn = args[args.indexOf('-C') + 1]
    const addr = /addr=([^,]+)/.exec(conn)?.[1] ?? ''
    let text = w.openName !== undefined && conn.startsWith(`user=${w.openName},`) ? 'port 22\nallowstreamlocalforwarding yes\n' : answer(addr)
    if (w.namedDiffers && args.includes('-f')) text += 'x\n'
    return { code: 0, stdout: text, stderr: '' }
  }
  const deps: Pick<SshdProbeDeps, 'run' | 'user' | 'makePrivateDir' | 'removeDir' | 'fs' | 'platform'> = {
    run,
    user: { name: w.name ?? 'u', isRoot: w.isRoot ?? false, home: '/home/u' },
    makePrivateDir: () => '/tmp/probe-1',
    removeDir: (p) => {
      removed.push(p)
    },
    platform: w.platform ?? 'linux',
    fs: {
      readText: (p) => files[p] ?? { kind: 'missing' },
      listDir: (p) => dirs[p] ?? { kind: 'missing' },
      ctimeNs: (p) => (p === '/etc/ssh' ? t(5) : null),
    },
  }
  return { deps, calls, removed }
}

// What a real Mac prints (the shapes pinned in support-access-sshd-darwin.test.ts).
const PAIR = 'tcp4       0      0  *.22                   *.*                    LISTEN\ntcp6       0      0  *.22                   *.*                    LISTEN\n'
const PLIST = JSON.stringify({
  Label: 'com.openssh.sshd',
  Program: '/usr/libexec/sshd-keygen-wrapper',
  ProgramArguments: ['sshd-keygen-wrapper'],
  inetdCompatibility: { Wait: false },
  Sockets: { Listeners: { SockServiceName: 'ssh' } },
})
const JOB = [
  'path = /System/Library/LaunchDaemons/ssh.plist',
  'program = /usr/libexec/sshd-keygen-wrapper',
  'arguments = {',
  'sshd-keygen-wrapper',
  '}',
  'sockets = {',
  '"Listeners" = {',
  'service name = ssh',
  '}',
  '}',
  'properties = inetd-compatible | system service',
].join('\n')

function macWorld(w: World) {
  const base = world({ ...w, platform: 'darwin', noListener: true })
  const run: SshdProbeDeps['run'] = async (file, args, ms) => {
    const said = (stdout: string | null): ProgramResult => {
      base.calls.push({ file, args })
      return stdout === null ? { code: 1, stdout: '', stderr: '' } : { code: 0, stdout, stderr: '' }
    }
    if (file.endsWith('/id')) return said(args[2] === w.strangerName ? null : '501\n')
    if (file.endsWith('/dsmemberutil')) return said('GUID-U\n')
    if (file.endsWith('/dscl') && args[0] === '/Search') return said(w.account === undefined ? 'RecordName: u alias.example\nRealName:\n Full Name\n' : w.account)
    if (file.endsWith('/dscl')) {
      const record: Record<string, string | null> = { RealName: LOCK_GROUP_MARK, GroupMembership: 'u', GroupMembers: 'GUID-U', NestedGroups: null, ...w.group }
      const value = args[2] === '/Groups/_marveen_sl_501' ? record[args[3]] : null
      return said(value === null ? `No such key: ${args[3]}\n` : `${args[3]}: ${value}\n`)
    }
    if (file.endsWith('/netstat')) return said(w.netstat === undefined ? PAIR : w.netstat)
    if (file.endsWith('/plutil')) return said(PLIST)
    if (args[0] === 'print-disabled') return said(`"com.openssh.sshd" => ${w.jobNotEnabled ? 'disabled' : 'enabled'}`)
    if (file.endsWith('/launchctl')) return said(JOB)
    return base.deps.run(file, args, ms)
  }
  const fs = { ...base.deps.fs, owner: () => ({ uid: 0, mode: w.looseMode ? 0o666 : 0o644 }) }
  return { ...base, deps: { ...base.deps, run, fs } }
}

describe('streamLocalStatus on macOS', () => {
  it('closed: local, the four launchd checks hold (no pidfile is looked for), the drop-in and its group are in order', async () => {
    expect(await streamLocalStatus(macWorld({ dropIn: 'exact' }).deps)).toBe('closed')
  })
  it('closed: no drop-in of ours, the owner\'s own lines close it', async () => {
    expect(await streamLocalStatus(macWorld({ dropIn: 'absent' }).deps)).toBe('closed')
  })
  it('asks about every name of the account, from both addresses', async () => {
    const w = macWorld({ dropIn: 'exact' })
    await streamLocalStatus(w.deps)
    const asked = w.calls.filter((c) => c.args[0] === '-T' && !c.args.includes('-f')).map((c) => c.args[c.args.length - 1])
    expect(asked).toEqual(
      ['u', 'U', 'alias.example', 'Full Name'].flatMap((n) => STREAMLOCAL_ASK_ADDRESSES.map((a) => `user=${n},host=localhost,addr=${a}`)),
    )
  })
  it.each(['U', 'alias.example', 'Full Name'])('open: sshd says yes for the name %s only', async (openName) => {
    expect(await streamLocalStatus(macWorld({ dropIn: 'exact', openName }).deps)).toBe('open')
  })
  it('a name that leads to no account is not asked about; the upper case always is', async () => {
    expect(await streamLocalStatus(macWorld({ dropIn: 'exact', openName: 'alias.example', strangerName: 'alias.example' }).deps)).toBe('closed')
    expect(await streamLocalStatus(macWorld({ dropIn: 'exact', openName: 'U', strangerName: 'U' }).deps)).toBe('open')
  })
  it('a name with a comma cannot be asked about, and does not stop the answer', async () => {
    const w = macWorld({ dropIn: 'exact', account: 'RecordName: u\nRealName:\n Name, Full\n' })
    expect(await streamLocalStatus(w.deps)).toBe('closed')
    expect(w.calls.some((c) => c.args.some((a) => a.startsWith('user=Name')))).toBe(false)
  })
  it('unknown: the names of the account cannot be read, and the drop-in is not ours', async () => {
    expect(await streamLocalStatus(macWorld({ dropIn: 'absent', account: null }).deps)).toBe('unknown')
  })
  it.each<[string, Record<string, string | null>]>([
    ['made by someone else', { RealName: 'x' }],
    ['with another member', { GroupMembership: 'u v' }],
    ['with another member id', { GroupMembers: 'GUID-U GUID-V' }],
    ['with a group in it', { NestedGroups: 'GUID-G' }],
    ['without the user', { GroupMembership: null, GroupMembers: null }],
  ])('a group %s: neither closed nor placed', async (_name, group) => {
    expect(await streamLocalStatus(macWorld({ dropIn: 'exact', group }).deps)).toBe('unknown')
    expect(await streamLocalStatus(macWorld({ dropIn: 'exact', group, jobNotEnabled: true }).deps)).toBe('unknown')
  })
  it('a drop-in that matches the user, not the group, is not the script\'s', async () => {
    expect(await streamLocalStatus(macWorld({ dropIn: 'other' }).deps)).toBe('unknown')
  })
  it('open: sshd says yes, for either address', async () => {
    expect(await streamLocalStatus(macWorld({ values: { '127.0.0.1': 'yes' } }).deps)).toBe('open')
    expect(await streamLocalStatus(macWorld({ values: { '127.0.0.1': 'local', '198.51.100.7': 'yes' } }).deps)).toBe('open')
  })
  it('none: nothing listens on port 22 (Remote Login off), and sshd is not asked', async () => {
    const w = macWorld({ netstat: 'tcp4 0 0 127.0.0.1.3420 *.* LISTEN\n', values: { '127.0.0.1': 'yes' } })
    expect(await streamLocalStatus(w.deps)).toBe('none')
    expect(w.calls.some((c) => c.args[0] === '-T')).toBe(false)
  })
  it('not none: something listens on port 22, on one address only or in another shape', async () => {
    for (const line of ['tcp4 0 0 127.0.0.1.22 *.* LISTEN\n', 'tcp46 0 0 ::1:22 *.* LISTEN\n']) {
      expect(await streamLocalStatus(macWorld({ netstat: line, values: { '127.0.0.1': 'yes' } }).deps)).toBe('open')
    }
    // a connection to port 22 or port 122 is not a listener on it
    const other = 'tcp4 0 0 10.0.0.2.22 10.0.0.3.50000 ESTABLISHED\ntcp4 0 0 *.122 *.* LISTEN\nudp4 0 0 *.22 *.*\n'
    expect(await streamLocalStatus(macWorld({ netstat: other, values: { '127.0.0.1': 'yes' } }).deps)).toBe('none')
  })
  it('netstat gives no answer: not none; open stays open, local is unknown', async () => {
    expect(await streamLocalStatus(macWorld({ netstat: null, values: { '127.0.0.1': 'yes' } }).deps)).toBe('open')
    expect(await streamLocalStatus(macWorld({ netstat: null }).deps)).toBe('unknown')
  })
  it('unknown, never closed: a check on the daemon or the files does not hold', async () => {
    expect(await streamLocalStatus(macWorld({ jobNotEnabled: true }).deps)).toBe('unknown')
    expect(await streamLocalStatus(macWorld({ looseMode: true }).deps)).toBe('unknown')
    expect(await streamLocalStatus(macWorld({ netstat: PAIR + 'tcp4 0 0 127.0.0.1.22 *.* LISTEN\n' }).deps)).toBe('unknown')
  })
  it('placed: the same unprovable answers with our own drop-in intact', async () => {
    expect(await streamLocalStatus(macWorld({ jobNotEnabled: true, dropIn: 'exact' }).deps)).toBe('placed')
  })
})

describe('accountNames', () => {
  it('reads both shapes of dscl, once each, and nothing of another key', () => {
    expect(accountNames('u', 'RealName: Solo\nRecordName: u a.b')).toEqual(['u', 'U', 'Solo', 'a.b'])
    expect(accountNames('u', 'RecordName:\n u\n old name\nRealName:\n Full Name\nOther:\n nope')).toEqual(['u', 'U', 'old name', 'Full Name'])
    expect(accountNames('u', 'RecordName: u\nNo such key: RealName')).toEqual(['u', 'U'])
    expect(accountNames('u', null)).toBeNull()
  })
})

describe('streamLocalValue', () => {
  it('reads the first allowstreamlocalforwarding line, lower case', () => {
    expect(streamLocalValue('port 22\nallowstreamlocalforwarding Local\nallowstreamlocalforwarding yes\n')).toBe('local')
    expect(streamLocalValue('port 22\n')).toBeNull()
  })
})

describe('streamLocalStatus', () => {
  it('closed: local for both addresses, the listener read everything after its last change', async () => {
    const { deps, removed } = world({})
    expect(await streamLocalStatus(deps)).toBe('closed')
    expect(removed).toEqual(['/tmp/probe-1'])
  })
  it('closed also with no', async () => {
    expect(await streamLocalStatus(world({ values: { '127.0.0.1': 'no' } }).deps)).toBe('closed')
  })
  it('open: yes, all or remote', async () => {
    for (const v of ['yes', 'all', 'remote']) expect(await streamLocalStatus(world({ values: { '127.0.0.1': v } }).deps)).toBe('open')
  })
  it('open: only the outside address is open (an earlier Match Address block)', async () => {
    expect(await streamLocalStatus(world({ values: { '127.0.0.1': 'local', '198.51.100.7': 'yes' } }).deps)).toBe('open')
  })
  it('open: the files say local but the listener has not reloaded since', async () => {
    expect(await streamLocalStatus(world({ reloadPending: true }).deps)).toBe('open')
  })
  it('unknown, never closed: an Include folder cannot be listed', async () => {
    expect(await streamLocalStatus(world({ unlistable: true }).deps)).toBe('unknown')
  })
  it('unknown, never closed: -f /etc/ssh/sshd_config answers otherwise', async () => {
    expect(await streamLocalStatus(world({ namedDiffers: true }).deps)).toBe('unknown')
  })
  it('unknown: no listener to prove the answer', async () => {
    expect(await streamLocalStatus(world({ noListener: true }).deps)).toBe('unknown')
  })
  it('unknown: sshd -T fails, the value is missing, or the throwaway key cannot be made', async () => {
    expect(await streamLocalStatus(world({ tFails: true }).deps)).toBe('unknown')
    expect(await streamLocalStatus(world({ values: { '127.0.0.1': null } }).deps)).toBe('unknown')
    const k = world({ keygenCode: 1 })
    expect(await streamLocalStatus(k.deps)).toBe('unknown')
    expect(k.removed).toEqual(['/tmp/probe-1'])
  })
  it('unknown: a user name that is not plain is not put into the -C argument', async () => {
    const w = world({ name: 'a,addr=1.2.3.4' })
    expect(await streamLocalStatus(w.deps)).toBe('unknown')
    expect(w.calls.some((c) => c.args.includes('-T'))).toBe(false)
  })
  it('none: no sshd, or neither Linux nor macOS', async () => {
    expect(await streamLocalStatus(world({ versionCode: null }).deps)).toBe('none')
    const other = world({ platform: 'freebsd' })
    expect(await streamLocalStatus(other.deps)).toBe('none')
    expect(other.calls).toEqual([])
  })
  it('asks sshd with the throwaway host key, for this user, both addresses, and the named main file', async () => {
    const w = world({})
    await streamLocalStatus(w.deps)
    const t = w.calls.filter((c) => c.args[0] === '-T')
    expect(t.map((c) => c.args.join(' '))).toEqual([
      '-T -h /tmp/probe-1/probe_host_key -C user=u,host=localhost,addr=127.0.0.1',
      '-T -h /tmp/probe-1/probe_host_key -C user=u,host=localhost,addr=198.51.100.7',
      '-T -h /tmp/probe-1/probe_host_key -f /etc/ssh/sshd_config -C user=u,host=localhost,addr=127.0.0.1',
    ])
  })
  it('as root: no throwaway key, no -f check', async () => {
    const w = world({ isRoot: true })
    expect(await streamLocalStatus(w.deps)).toBe('closed')
    expect(w.calls.some((c) => c.file.endsWith('ssh-keygen'))).toBe(false)
    expect(w.calls.filter((c) => c.args[0] === '-T').every((c) => !c.args.includes('-h') && !c.args.includes('-f'))).toBe(true)
  })
  describe('placed: an unprovable answer with our own drop-in intact stays silent', () => {
    it('sshd -T fails as non-root (a root-only file in sshd_config.d), our drop-in is exact: placed', async () => {
      expect(await streamLocalStatus(world({ tFails: true, dropIn: 'exact' }).deps)).toBe('placed')
    })
    it('an unlistable folder or no listener, our drop-in is exact: placed', async () => {
      expect(await streamLocalStatus(world({ unlistable: true, dropIn: 'exact' }).deps)).toBe('placed')
      expect(await streamLocalStatus(world({ noListener: true, dropIn: 'exact' }).deps)).toBe('placed')
    })
    it('the drop-in is absent or not letter for letter ours: still unknown', async () => {
      expect(await streamLocalStatus(world({ tFails: true, dropIn: 'absent' }).deps)).toBe('unknown')
      expect(await streamLocalStatus(world({ tFails: true, dropIn: 'other' }).deps)).toBe('unknown')
      const w = world({ tFails: true, dropIn: 'exact' })
      const read = w.deps.fs.readText
      const plusLine = { ...w.deps, fs: { ...w.deps.fs, readText: (p: string, m: number) => { const r = read(p, m); return r.kind === 'ok' && p === lockDropInPath('u') ? { ...r, text: r.text + 'AllowStreamLocalForwarding yes\n' } : r } } }
      expect(await streamLocalStatus(plusLine)).toBe('unknown')
    })
    it('the drop-in of another user does not count', async () => {
      const w = world({ tFails: true, dropIn: 'exact', name: 'v' })
      expect(await streamLocalStatus(w.deps)).toBe('unknown')
    })
    it('open is never softened: an exact drop-in the listener has not read, or an earlier block that wins', async () => {
      expect(await streamLocalStatus(world({ reloadPending: true, dropIn: 'exact' }).deps)).toBe('open')
      expect(await streamLocalStatus(world({ values: { '127.0.0.1': 'yes' }, dropIn: 'exact' }).deps)).toBe('open')
    })
    it('closed stays closed', async () => {
      expect(await streamLocalStatus(world({ dropIn: 'exact' }).deps)).toBe('closed')
    })
    it("lockDropInText is the lock script's text, letter for letter", () => {
      const script = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'sshd-streamlocal-lock.sh'), 'utf8')
      const m = /^text="([^"]*)"$/m.exec(script)
      expect(m).not.toBeNull()
      // the script writes it with printf '%s\n'
      expect(lockDropInText('User inst')).toBe((m as RegExpExecArray)[1].replace(/\$WHO/g, 'User inst') + '\n')
      expect(script).toContain('WHO="User $U"; GRP=""\n')
      expect(script).toContain('GRP="_marveen_sl_$(id -u -- "$U")"; WHO="Group $GRP"\n')
      expect(lockGroupName('501')).toBe('_marveen_sl_501')
      expect(script).toContain(`\nGMARK=${LOCK_GROUP_MARK}\n`)
      expect(script).toContain('FILE="$DIR/00-marveen-streamlocal-$U.conf"')
      expect(lockDropInPath('inst')).toBe('/etc/ssh/sshd_config.d/00-marveen-streamlocal-inst.conf')
    })
  })
  it('a throwing dependency is unknown, never a rejection', async () => {
    const w = world({})
    const deps = { ...w.deps, makePrivateDir: () => { throw new Error('no tmp') } }
    expect(await streamLocalStatus(deps)).toBe('unknown')
  })
})
