import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { LAUNCHCTL_PROGRAM, NETSTAT_PROGRAM, PLUTIL_PROGRAM } from '../support-access-sshd-darwin.js'
import {
  createSshdProbeDeps,
  currentLoginUser,
  probeSshd,
  reachableLocalAddresses,
  SSHD_PROBE_MAX_QUERIES,
  SSHD_PROBE_TIMEOUT_MS,
  SSHD_PROGRAM,
  SSH_KEYGEN_PROGRAM,
  type LocalInterfaceAddress,
  type ProgramResult,
  type SshdProbeDeps,
} from '../support-access-sshd-run.js'
import { guardedEnv } from './setup/live-session-guard.js'

const V_10_0 = 'OpenSSH_10.0p2 Debian-7+deb13u4, OpenSSL 3.5.7 9 Jun 2026\n'
// What 8.9 answers to -V: exit code 1, everything on the error output (measured).
const V_8_9_USAGE = `unknown option -- V
OpenSSH_8.9p1 Ubuntu-3ubuntu0.18, OpenSSL 3.0.2 15 Mar 2022
usage: sshd [-46DdeiqTt] [-C connection_spec] [-c host_cert_file]
`

/** The lines of a real `sshd -T` answer that matter here (order as sshd prints them). */
function sshdT(
  over: { ports?: number[]; tunnel?: string; usedns?: string; listen?: string[]; keysFile?: string; force?: string; acceptEnv?: string[] } = {},
): string {
  const ports = over.ports ?? [22]
  return (
    ports.map((p) => 'port ' + p + '\n').join('') +
    'addressfamily any\n' +
    ports.map((p) => 'listenaddress [::]:' + p + '\nlistenaddress 0.0.0.0:' + p + '\n').join('') +
    (over.listen ?? []).map((a) => 'listenaddress ' + a + ':' + ports[0] + '\n').join('') +
    'permitrootlogin without-password\n' +
    'usedns ' + (over.usedns ?? 'no') + '\n' +
    'trustedusercakeys none\n' +
    'authorizedkeyscommand none\n' +
    'authorizedkeysfile ' + (over.keysFile ?? '.ssh/authorized_keys .ssh/authorized_keys2') + '\n' +
    'permittunnel ' + (over.tunnel ?? 'no') + '\n' +
    'forcecommand ' + (over.force ?? 'none') + '\n' +
    'pidfile /run/sshd.pid\n' +
    // The stock Debian line, as 9.6 prints it: one line per pattern (measured).
    (over.acceptEnv ?? ['LANG', 'LC_*']).map((p) => 'acceptenv ' + p + '\n').join('')
  )
}

const SOURCES = ['203.0.113.7/32', '2001:db8::7/128']
const INTERFACES: LocalInterfaceAddress[] = [
  { address: '127.0.0.1', internal: true },
  { address: '::1', internal: true },
  { address: '192.0.2.10', internal: false },
  { address: '2001:db8::10', internal: false },
  { address: 'fe80::1c2b:3aff:fe4d:5e6f', internal: false },
]

interface Call {
  file: string
  args: string[]
  timeoutMs: number
}

/** The value of one `key=` part of the `-C` argument of a call, or null. */
function part(args: readonly string[], key: string): string | null {
  const c = args.indexOf('-C')
  if (c === -1) return null
  const found = args[c + 1].split(',').find((p) => p.startsWith(key + '='))
  return found === undefined ? null : found.slice(key.length + 1)
}

function fake(
  over: {
    isRoot?: boolean
    home?: string
    interfaces?: LocalInterfaceAddress[]
    version?: ProgramResult
    answer?: (args: readonly string[]) => ProgramResult | string
    interfacesThrow?: boolean
    keygen?: ProgramResult
    machine?: Machine
    platform?: string
    makeDirThrows?: boolean
    /** macOS: what plutil, launchctl and netstat print (each null = the program failed). */
    darwin?: Partial<Record<'plist' | 'disabled' | 'job' | 'netstat', string | null>>
    /** macOS: these programs print their usual text and still exit with 1. */
    darwinExit1?: readonly ('plist' | 'disabled' | 'job' | 'netstat')[]
  } = {},
): { deps: SshdProbeDeps; calls: Call[]; made: string[]; removed: string[] } {
  const calls: Call[] = []
  const made: string[] = []
  const removed: string[] = []
  const machine = over.machine ?? goodMachine()
  const deps: SshdProbeDeps = {
    run: async (file, args, timeoutMs) => {
      calls.push({ file, args: [...args], timeoutMs })
      if (file === SSH_KEYGEN_PROGRAM) return over.keygen ?? { code: 0, stdout: '', stderr: '' }
      const darwinOut = (key: 'plist' | 'disabled' | 'job' | 'netstat'): ProgramResult => {
        const text = over.darwin !== undefined && key in over.darwin ? over.darwin[key] : MAC[key]
        if (text === null || text === undefined) return { code: 1, stdout: '', stderr: 'x' }
        return { code: over.darwinExit1?.includes(key) === true ? 1 : 0, stdout: text, stderr: '' }
      }
      if (file === PLUTIL_PROGRAM) return darwinOut('plist')
      if (file === LAUNCHCTL_PROGRAM) return darwinOut(args[0] === 'print-disabled' ? 'disabled' : 'job')
      if (file === NETSTAT_PROGRAM) return darwinOut('netstat')
      if (args[0] === '-V') return over.version ?? { code: 0, stdout: V_10_0, stderr: '' }
      const out = over.answer === undefined ? sshdT() : over.answer(args)
      return typeof out === 'string' ? { code: 0, stdout: out, stderr: '' } : out
    },
    user: {
      name: over.isRoot === false ? 'marveen' : 'root',
      isRoot: over.isRoot !== false,
      home: over.home ?? (over.isRoot === false ? '/home/marveen' : '/root'),
    },
    interfaceAddresses: () => {
      if (over.interfacesThrow === true) throw new Error('interface list exploded')
      return over.interfaces ?? INTERFACES
    },
    makePrivateDir: () => {
      if (over.makeDirThrows === true) throw new Error('no temp folder')
      const dir = '/scratch/probe-' + (made.length + 1)
      made.push(dir)
      return dir
    },
    removeDir: (path) => {
      removed.push(path)
    },
    fs: machineFs(machine),
    platform: over.platform ?? 'linux',
  }
  return { deps, calls, made, removed }
}

/** The files a non-root probe reads, as a map: a text with its mtime, or "unreadable"; folders list their names. */
interface Machine {
  files: Map<string, { text: string; ctimeNs: bigint } | 'unreadable'>
  dirs: Map<string, { names: string[]; ctimeNs: bigint } | 'unlistable'>
  /** Owner and mode by path; a path not named is root's, 0644 (files) or 0755 (folders). */
  owners?: Map<string, { uid: number; mode: number } | null>
}

// macOS 26 as measured (EREDMENY 5.17, 5.18): the plist and launchd's job view verbatim; print-disabled and netstat
// carry the measured lines.
const MAC_DIR = join(__dirname, 'fixtures', 'support-sshd-darwin')
const MAC = {
  plist: readFileSync(join(MAC_DIR, 'ssh-plist.json'), 'utf8'),
  disabled: 'disabled services = {\n\t\t"com.openssh.sshd" => enabled\n\t}\n',
  job: readFileSync(join(MAC_DIR, 'launchctl-print-job.txt'), 'utf8'),
  netstat: 'tcp4       0      0  *.22                   *.*                    LISTEN\ntcp6       0      0  *.22                   *.*                    LISTEN\n',
}

/** A stock macOS 26: the main file, the one drop-in, and the nested Include it brings (measured). No pidfile, no /proc. */
function macMachine(): Machine {
  return {
    files: new Map<string, { text: string; ctimeNs: bigint } | 'unreadable'>([
      ['/etc/ssh/sshd_config', { text: 'Include /etc/ssh/sshd_config.d/*\n#Port 22\n', ctimeNs: 100n }],
      ['/etc/ssh/sshd_config.d/100-macos.conf', { text: 'UsePAM yes\nAcceptEnv LANG LC_*\nInclude /etc/ssh/crypto.conf\n', ctimeNs: 100n }],
      ['/etc/ssh/crypto.conf', { text: 'Ciphers aes256-gcm@openssh.com\n', ctimeNs: 100n }],
    ]),
    dirs: new Map<string, { names: string[]; ctimeNs: bigint } | 'unlistable'>([
      ['/etc/ssh', { names: ['crypto.conf', 'sshd_config', 'sshd_config.d'], ctimeNs: 90n }],
      ['/etc/ssh/sshd_config.d', { names: ['100-macos.conf'], ctimeNs: 90n }],
    ]),
  }
}

/** A stock Debian machine with a listener: one drop-in, the pidfile written after every config file. */
function goodMachine(): Machine {
  return {
    files: new Map<string, { text: string; ctimeNs: bigint } | 'unreadable'>([
      ['/etc/ssh/sshd_config', { text: 'Include /etc/ssh/sshd_config.d/*.conf\nKbdInteractiveAuthentication no\n', ctimeNs: 100n }],
      ['/etc/ssh/sshd_config.d/50-cloud.conf', { text: 'PasswordAuthentication no\n', ctimeNs: 150n }],
      ['/run/sshd.pid', { text: '812\n', ctimeNs: 200n }],
      ['/proc/812/comm', { text: 'sshd\n', ctimeNs: 0n }],
      ['/proc/812/cmdline', { text: 'sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups\0', ctimeNs: 0n }],
    ]),
    dirs: new Map<string, { names: string[]; ctimeNs: bigint } | 'unlistable'>([
      ['/etc/ssh', { names: ['sshd_config', 'sshd_config.d'], ctimeNs: 90n }],
      ['/etc/ssh/sshd_config.d', { names: ['50-cloud.conf'], ctimeNs: 120n }],
    ]),
  }
}

function machineFs(m: Machine): SshdProbeDeps['fs'] {
  return {
    readText: (path) => {
      const f = m.files.get(path)
      if (f === undefined) return { kind: 'missing' }
      return f === 'unreadable' ? { kind: 'unreadable' } : { kind: 'ok', text: f.text, ctimeNs: f.ctimeNs }
    },
    listDir: (path) => {
      const d = m.dirs.get(path)
      if (d === undefined) return { kind: 'missing' }
      return d === 'unlistable' ? { kind: 'unlistable' } : { kind: 'ok', names: d.names, ctimeNs: d.ctimeNs }
    },
    ctimeNs: (path) => {
      const f = m.files.get(path)
      if (f !== undefined && f !== 'unreadable') return f.ctimeNs
      const d = m.dirs.get(path)
      return d !== undefined && d !== 'unlistable' ? d.ctimeNs : null
    },
    owner: (path) => {
      if (m.owners?.has(path)) return m.owners.get(path) ?? null
      return m.dirs.has(path) ? { uid: 0, mode: 0o40755 } : { uid: 0, mode: 0o100644 }
    },
  }
}

const queries = (calls: Call[]): Call[] => calls.filter((c) => c.file === SSHD_PROGRAM && c.args[0] === '-T')

// The real dependencies, against real programs (Dani's review of #2765: nothing imported them before).
describe('createSshdProbeDeps', () => {
  const deps = createSshdProbeDeps()

  it('starts a program without a shell of its own, with a fixed PATH and the C locale, and hands back its exit code', async () => {
    const out = await deps.run('/bin/sh', ['-c', 'printf "%s|%s|%s" "$PATH" "$LC_ALL" "${HOME-unset}"; exit 3'], 5000)
    const { PATH } = guardedEnv({ PATH: '/usr/sbin:/usr/bin:/sbin:/bin' }) // what the suite's live-session seam makes of it
    expect(out).toEqual({ code: 3, stdout: `${PATH}|C|unset`, stderr: '' })
    expect(await deps.run('/bin/sh', ['-c', 'echo "$1"', 'x', 'a;b $(c)'], 5000)).toMatchObject({ code: 0, stdout: 'a;b $(c)\n' })
  })

  it('gives code null for a program that cannot be started, that runs out of time, or that prints more than 1 MiB', async () => {
    expect((await deps.run('/nonexistent/program', [], 5000)).code).toBeNull()
    const started = Date.now()
    expect((await deps.run('/bin/sh', ['-c', 'sleep 5'], 200)).code).toBeNull()
    expect(Date.now() - started).toBeLessThan(4000)
    expect((await deps.run('/bin/sh', ['-c', 'head -c 1100000 /dev/zero'], 5000)).code).toBeNull()
    expect((await deps.run('/bin/sh', ['-c', 'head -c 1000000 /dev/zero'], 5000)).code).toBe(0)
  })

  it('takes the user from the user database, and lists the interface addresses', () => {
    expect(deps.user).toEqual(currentLoginUser())
    expect(deps.user.name).toBe(userInfo().username)
    const all = deps.interfaceAddresses()
    expect(all.some((a) => a.internal)).toBe(true)
    expect(all.every((a) => typeof a.address === 'string' && typeof a.internal === 'boolean')).toBe(true)
  })
})

describe('reachableLocalAddresses', () => {
  it('keeps the routable addresses, sorted, once each', () => {
    expect(
      reachableLocalAddresses([
        ...INTERFACES,
        { address: '2001:DB8::10', internal: false },
        { address: '192.0.2.10', internal: false },
        { address: '10.0.0.5', internal: false },
      ]),
    ).toEqual(['10.0.0.5', '192.0.2.10', '2001:db8::10'])
  })

  it.each([
    ['a loopback interface address', { address: '192.0.2.99', internal: true }],
    ['an IPv4 loopback address on another interface', { address: '127.0.0.53', internal: false }],
    ['the IPv6 loopback address on another interface', { address: '::1', internal: false }],
    ['an IPv4 link-local address', { address: '169.254.10.20', internal: false }],
    ['an IPv6 link-local address', { address: 'fe80::1', internal: false }],
    ['an IPv6 link-local address from the upper part of the range', { address: 'febf::1', internal: false }],
    ['an address with a zone id', { address: '2001:db8::1%eth0', internal: false }],
    ['something that is not an address', { address: 'eth0', internal: false }],
  ])('leaves out %s', (_label, entry) => {
    expect(reachableLocalAddresses([entry])).toEqual([])
  })

  it('keeps an address that only looks like a link-local one', () => {
    expect(reachableLocalAddresses([{ address: 'fec0::1', internal: false }, { address: '169.25.4.1', internal: false }])).toEqual([
      '169.25.4.1',
      'fec0::1',
    ])
  })
})

describe('probeSshd', () => {
  it('as root: asks the version, then about every connection, by absolute path, with fixed arguments and no host key', async () => {
    const { deps, calls } = fake()
    expect(await probeSshd({ fromCidrs: SOURCES }, deps)).toEqual({
      ok: true,
      version: { major: 10, minor: 0 },
      keysFiles: ['authorized_keys', 'authorized_keys2'],
      listenPorts: [22],
      hostKeyFiles: [],
    })
    expect(SSHD_PROGRAM).toBe('/usr/sbin/sshd')
    expect(calls[0]).toEqual({ file: '/usr/sbin/sshd', args: ['-V'], timeoutMs: 5000 })
    expect(calls.every((c) => c.file === '/usr/sbin/sshd' && c.timeoutMs === SSHD_PROBE_TIMEOUT_MS)).toBe(true)
    expect(queries(calls).map((c) => c.args)).toEqual([
      ['-T', '-C', 'user=root,addr=203.0.113.7,host=203.0.113.7,laddr=192.0.2.10,lport=22'],
      ['-T', '-C', 'user=root,addr=203.0.113.7,host=203.0.113.7,laddr=2001:db8::10,lport=22'],
      ['-T', '-C', 'user=root,addr=2001:db8::7,host=2001:db8::7,laddr=192.0.2.10,lport=22'],
      ['-T', '-C', 'user=root,addr=2001:db8::7,host=2001:db8::7,laddr=2001:db8::10,lport=22'],
    ])
  })

  it('reads the version from the usage text an older sshd prints with exit code 1', async () => {
    const { deps } = fake({ version: { code: 1, stdout: '', stderr: V_8_9_USAGE } })
    expect(await probeSshd({ fromCidrs: SOURCES }, deps)).toMatchObject({ ok: true, version: { major: 8, minor: 9 } })
  })

  // The non-root proof (nonroot-terv-v2, Dani 78260).
  it('as another user on a provable machine: a throwaway host key on every query, one -f query, and an ok', async () => {
    const { deps, calls, made, removed } = fake({ isRoot: false })
    expect(await probeSshd({ fromCidrs: SOURCES }, deps)).toEqual({
      ok: true,
      version: { major: 10, minor: 0 },
      keysFiles: ['authorized_keys', 'authorized_keys2'],
      listenPorts: [22],
      hostKeyFiles: [],
    })
    expect(calls[1]).toEqual({
      file: '/usr/bin/ssh-keygen',
      args: ['-q', '-t', 'ed25519', '-N', '', '-f', '/scratch/probe-1/probe_host_key'],
      timeoutMs: 5000,
    })
    for (const q of queries(calls)) {
      expect(q.args.slice(0, 3)).toEqual(['-T', '-h', '/scratch/probe-1/probe_host_key'])
      expect(part(q.args, 'user')).toBe('marveen')
    }
    // The discovery query, the same one with -f, then the rest of the plan (the first answer is reused).
    expect(queries(calls)[1].args.slice(3, 5)).toEqual(['-f', '/etc/ssh/sshd_config'])
    expect(queries(calls).filter((q) => q.args.includes('-f'))).toHaveLength(1)
    expect(queries(calls)).toHaveLength(5)
    expect(made).toEqual(['/scratch/probe-1'])
    expect(removed).toEqual(['/scratch/probe-1'])
  })

  // The host key cross-check (Dani 79778): sshd prints the -h key as a hostkey line (measured, 10.2p1, not root).
  it('as another user: the throwaway -h key is not among the hostkey files handed over', async () => {
    const answer = (args: readonly string[]): string => {
      const h = args.indexOf('-h')
      return sshdT() + (h >= 0 ? 'hostkey ' + args[h + 1] + '\n' : '') + 'hostkey /etc/ssh/custom_ed25519_key\n'
    }
    expect(await probeSshd({ fromCidrs: SOURCES }, fake({ isRoot: false, answer }).deps)).toMatchObject({
      ok: true,
      hostKeyFiles: ['/etc/ssh/custom_ed25519_key'],
    })
  })

  it.each<[string, (m: Machine) => void, string]>([
    ['an Include folder it cannot list', (m) => m.dirs.set('/etc/ssh/sshd_config.d', 'unlistable'), 'sshd_config_include_unlistable'],
    ['a nested Include folder it cannot list', (m) => {
      m.files.set('/etc/ssh/sshd_config.d/50-cloud.conf', { text: 'Include /etc/ssh/inner.d/*.conf\n', ctimeNs: 150n })
      m.dirs.set('/etc/ssh/inner.d', 'unlistable')
    }, 'sshd_config_include_unlistable'],
    ['a quoted Include path', (m) => m.files.set('/etc/ssh/sshd_config', { text: 'Include "/etc/ssh/a b.conf"\n', ctimeNs: 100n }), 'sshd_config_include_unparsed'],
    ['a main configuration it cannot read', (m) => m.files.set('/etc/ssh/sshd_config', 'unreadable'), 'sshd_config_unknown'],
    ['no pidfile', (m) => m.files.delete('/run/sshd.pid'), 'sshd_daemon_unknown'],
    ['a pidfile of a dead or other process', (m) => m.files.set('/proc/812/comm', { text: 'bash\n', ctimeNs: 0n }), 'sshd_daemon_unknown'],
    ['a listener started with -o', (m) => m.files.set('/proc/812/cmdline', { text: 'sshd: /usr/sbin/sshd -D -o PermitTunnel=yes [listener] 0 of 10-100 startups', ctimeNs: 0n }), 'sshd_daemon_options'],
    ['an edit newer than the last reload', (m) => m.files.set('/etc/ssh/sshd_config.d/50-cloud.conf', { text: 'PasswordAuthentication no\n', ctimeNs: 201n }), 'sshd_reload_pending'],
    // Dani's review of #2769, S1: a drop-in deleted without a reload changes no file, only its folder.
    ['a drop-in deleted without a reload', (m) => {
      m.files.delete('/etc/ssh/sshd_config.d/50-cloud.conf')
      m.dirs.set('/etc/ssh/sshd_config.d', { names: [], ctimeNs: 250n })
    }, 'sshd_reload_pending'],
    ['a change next to the main file without a reload', (m) => m.dirs.set('/etc/ssh', { names: ['sshd_config', 'sshd_config.d', 'new'], ctimeNs: 230n }), 'sshd_reload_pending'],
    ['a listener of another sshd binary', (m) => m.files.set('/proc/812/cmdline', { text: 'sshd: /usr/local/sbin/sshd -D [listener] 0 of 10-100 startups', ctimeNs: 0n }), 'sshd_daemon_unknown'],
  ])('as another user: refuses %s with its own reason, asks no more, and removes the key folder', async (_label, spoil, problem) => {
    const machine = goodMachine()
    spoil(machine)
    const { deps, calls, removed } = fake({ isRoot: false, machine })
    expect(await probeSshd({ fromCidrs: SOURCES }, deps)).toEqual({ ok: false, problem, version: { major: 10, minor: 0 } })
    // Only the discovery query and the -f query ran.
    expect(queries(calls)).toHaveLength(2)
    expect(removed).toEqual(['/scratch/probe-1'])
  })

  it('as another user: refuses when sshd -f /etc/ssh/sshd_config answers differently (it reads another file)', async () => {
    const { deps } = fake({ isRoot: false, answer: (args) => (args.includes('-f') ? sshdT({ usedns: 'yes' }) : sshdT()) })
    expect(await probeSshd({ fromCidrs: SOURCES }, deps)).toMatchObject({ ok: false, problem: 'sshd_config_unknown' })
  })

  it('as another user: refuses on a platform whose daemon check is not measured', async () => {
    expect(await probeSshd({ fromCidrs: SOURCES }, fake({ isRoot: false, platform: 'freebsd' }).deps)).toMatchObject({
      ok: false,
      problem: 'sshd_daemon_unknown',
    })
  })

  // macOS 26 (EREDMENY 5.17, 5.18; Dani 78522): launchd's job instead of a listener and a pidfile.
  it('as another user on macOS: answers on the measured machine, walking the nested Include, with no pidfile', async () => {
    const { deps, calls } = fake({ isRoot: false, platform: 'darwin', machine: macMachine() })
    expect(await probeSshd({ fromCidrs: SOURCES }, deps)).toMatchObject({ ok: true })
    expect(calls.filter((c) => c.file !== SSHD_PROGRAM && c.file !== SSH_KEYGEN_PROGRAM).map((c) => [c.file, ...c.args].join(' '))).toEqual([
      PLUTIL_PROGRAM + ' -convert json -o - /System/Library/LaunchDaemons/ssh.plist',
      LAUNCHCTL_PROGRAM + ' print-disabled system',
      LAUNCHCTL_PROGRAM + ' print system/com.openssh.sshd',
      NETSTAT_PROGRAM + ' -an',
    ])
  })

  it.each<[string, Parameters<typeof fake>[0], string]>([
    ['the plist with another argument', { darwin: { plist: MAC.plist.replace('["sshd-keygen-wrapper"]', '["sshd-keygen-wrapper","-x"]') } }, 'sshd_daemon_options'],
    ['plutil failing', { darwin: { plist: null } }, 'sshd_daemon_unknown'],
    ['Remote Login off', { darwin: { disabled: MAC.disabled.replace('enabled', 'disabled') } }, 'sshd_daemon_unknown'],
    ['the loaded job of another plist', { darwin: { job: MAC.job.replace('path = /System/Library/LaunchDaemons/ssh.plist', 'path = /Library/LaunchDaemons/x.plist') } }, 'sshd_daemon_unknown'],
    ['a second sshd on 22, bound to one address', { darwin: { netstat: MAC.netstat + 'tcp4 0 0 127.0.0.1.22 *.* LISTEN\n' } }, 'sshd_daemon_unknown'],
  ])('as another user on macOS: refuses %s', async (_label, over, problem) => {
    expect(await probeSshd({ fromCidrs: SOURCES }, fake({ isRoot: false, platform: 'darwin', machine: macMachine(), ...over }).deps)).toMatchObject({ ok: false, problem })
  })

  it.each([['plist'], ['disabled'], ['job'], ['netstat']] as const)('as another user on macOS: a program that exits with 1 is no answer, even with its usual text (%s)', async (key) => {
    expect(await probeSshd({ fromCidrs: SOURCES }, fake({ isRoot: false, platform: 'darwin', machine: macMachine(), darwinExit1: [key] }).deps)).toMatchObject({ ok: false, problem: 'sshd_daemon_unknown' })
  })

  it('as another user on macOS: refuses a configuration file or folder that is not root\'s, or that others can write', async () => {
    for (const [path, owner] of [
      ['/etc/ssh/crypto.conf', { uid: 501, mode: 0o100644 }],
      ['/etc/ssh/sshd_config.d/100-macos.conf', { uid: 0, mode: 0o100666 }],
      ['/etc/ssh/sshd_config.d', { uid: 0, mode: 0o40777 }],
      ['/etc/ssh/sshd_config', null],
    ] as const) {
      const machine = macMachine()
      machine.owners = new Map([[path, owner]])
      expect(await probeSshd({ fromCidrs: SOURCES }, fake({ isRoot: false, platform: 'darwin', machine }).deps)).toMatchObject({ ok: false, problem: 'sshd_daemon_unknown' })
    }
  })

  it('as root on macOS: none of the non-root checks run', async () => {
    const { deps, calls } = fake({ platform: 'darwin', machine: macMachine(), darwin: { plist: null, disabled: null, job: null, netstat: null } })
    expect(await probeSshd({ fromCidrs: SOURCES }, deps)).toMatchObject({ ok: true })
    expect(calls.every((c) => c.file === SSHD_PROGRAM)).toBe(true)
  })

  it('as another user: a failed or impossible host key is a refusal, and the folder still goes', async () => {
    const failed = fake({ isRoot: false, keygen: { code: 1, stdout: '', stderr: 'x' } })
    expect(await probeSshd({ fromCidrs: SOURCES }, failed.deps)).toMatchObject({ ok: false, problem: 'sshd_config_unknown' })
    expect(queries(failed.calls)).toHaveLength(0)
    expect(failed.removed).toEqual(['/scratch/probe-1'])
    expect(await probeSshd({ fromCidrs: SOURCES }, fake({ isRoot: false, makeDirThrows: true }).deps)).toMatchObject({
      ok: false,
      problem: 'sshd_config_unknown',
    })
  })

  it('as another user: the proof does not skip a single check (a tunnel under Match User is still refused)', async () => {
    const answer = (args: readonly string[]): string => sshdT({ ports: [22], tunnel: part(args, 'user') === 'marveen' && !args.includes('-f') && part(args, 'laddr') === '2001:db8::10' ? 'yes' : 'no' })
    expect(await probeSshd({ fromCidrs: SOURCES }, fake({ isRoot: false, answer }).deps)).toMatchObject({ ok: false, problem: 'tunnel_permitted' })
  })

  it('as another user: a version that cannot be read or is too old is still named first', async () => {
    expect(await probeSshd({ fromCidrs: SOURCES }, fake({ isRoot: false, version: { code: null, stdout: '', stderr: '' } }).deps)).toMatchObject({
      problem: 'sshd_version_unknown',
    })
    const old = { code: 0, stdout: 'OpenSSH_8.3p1 Debian-1\n', stderr: '' }
    expect(await probeSshd({ fromCidrs: SOURCES }, fake({ isRoot: false, version: old }).deps)).toMatchObject({ problem: 'sshd_too_old' })
  })

  it('as root: no host key, no -f query, no proof', async () => {
    const { deps, calls, made } = fake()
    expect(await probeSshd({ fromCidrs: SOURCES }, deps)).toMatchObject({ ok: true })
    expect(made).toEqual([])
    expect(queries(calls).some((q) => q.args.includes('-h') || q.args.includes('-f'))).toBe(false)
  })

  it('refuses, and starts nothing else, when sshd cannot be run', async () => {
    for (const version of [
      { code: null, stdout: '', stderr: '' },
      { code: null, stdout: V_10_0, stderr: '' },
    ]) {
      const { deps, calls } = fake({ version })
      expect(await probeSshd({ fromCidrs: SOURCES }, deps)).toMatchObject({ ok: false, problem: 'sshd_version_unknown' })
      expect(calls).toHaveLength(1)
    }
  })

  // S5 of Dani's review: the contract is a refusal, never a rejection.
  it('resolves with a refusal when a dependency throws, wherever it throws', async () => {
    const exploding = fake({
      answer: () => {
        throw new Error('spawn exploded')
      },
    })
    expect(await probeSshd({ fromCidrs: SOURCES }, exploding.deps)).toEqual({ ok: false, problem: 'sshd_config_unknown', version: null })
    expect(await probeSshd({ fromCidrs: SOURCES }, fake({ interfacesThrow: true }).deps)).toEqual({
      ok: false,
      problem: 'sshd_config_unknown',
      version: null,
    })
    const versionThrows: SshdProbeDeps = {
      ...fake().deps,
      run: async () => {
        throw new Error('no fork')
      },
    }
    expect(await probeSshd({ fromCidrs: SOURCES }, versionThrows)).toMatchObject({ ok: false, problem: 'sshd_config_unknown' })
  })

  // B1 of Dani's review, end to end: a ForceCommand replaces the bound command of the line.
  it.each<[string, string | null, string | null]>([
    ['global', null, null],
    ['Match User root', 'user', 'root'],
    ['Match Address 2001:db8::7', 'addr', '2001:db8::7'],
  ])('REFUSES when a ForceCommand is set (%s)', async (_label, key, value) => {
    const answer = (args: readonly string[]): string =>
      sshdT({ force: key === null || part(args, key) === value ? '/bin/echo FORCED here' : 'none' })
    expect(await probeSshd({ fromCidrs: SOURCES }, fake({ answer }).deps)).toMatchObject({ ok: false, problem: 'force_command_set' })
  })

  it('REFUSES when a client may send an environment name that can run code before the dispatcher', async () => {
    const wide = fake({ answer: () => sshdT({ acceptEnv: ['LANG', 'LC_*', '*'] }) })
    expect(await probeSshd({ fromCidrs: SOURCES }, wide.deps)).toMatchObject({ ok: false, problem: 'accept_env_too_wide' })
    const ubuntu = fake({ answer: () => sshdT({ acceptEnv: ['LANG', 'LC_*', 'COLORTERM', 'NO_COLOR'] }) })
    expect(await probeSshd({ fromCidrs: SOURCES }, ubuntu.deps)).toMatchObject({ ok: true })
    const none = fake({ answer: () => sshdT({ acceptEnv: [] }) })
    expect(await probeSshd({ fromCidrs: SOURCES }, none.deps)).toMatchObject({ ok: true })
  })

  it('refuses when the first answer cannot be read, and asks nothing more', async () => {
    for (const answer of [{ code: 255, stdout: '', stderr: 'no hostkeys available' }, { code: null, stdout: sshdT(), stderr: '' }, '']) {
      const { deps, calls } = fake({ answer: () => answer })
      expect(await probeSshd({ fromCidrs: SOURCES }, deps)).toMatchObject({ ok: false, problem: 'sshd_config_unknown' })
      expect(queries(calls)).toHaveLength(1)
    }
  })

  it('does not take the text of a query that did not exit with 0, even a complete one', async () => {
    let n = 0
    const { deps } = fake({ answer: () => (++n === 3 ? { code: 1, stdout: sshdT(), stderr: '' } : sshdT()) })
    expect(await probeSshd({ fromCidrs: SOURCES }, deps)).toMatchObject({ ok: false, problem: 'sshd_config_unknown' })
  })

  it('asks about EVERY port the first answer names', async () => {
    const { deps, calls } = fake({ answer: () => sshdT({ ports: [22, 2222] }) })
    expect(await probeSshd({ fromCidrs: SOURCES }, deps)).toMatchObject({ ok: true })
    // Two sources, two local addresses, two ports; the first answer is used, not asked for again.
    expect(queries(calls)).toHaveLength(8)
    expect(queries(calls).filter((c) => part(c.args, 'lport') === '2222')).toHaveLength(4)
    expect(new Set(queries(calls).map((c) => c.args.join(' '))).size).toBe(8)
  })

  // POSITIVE CONTROLS, end to end: the tunnel is switched on only inside one
  // Match block, the global value is no. Measured: sshd prints the block's value
  // only for a query that names the matching criterion.
  it.each<[string, string, string]>([
    ['Match LocalPort 2222', 'lport', '2222'],
    ['Match LocalAddress 2001:db8::10', 'laddr', '2001:db8::10'],
    ['Match Address 2001:db8::7', 'addr', '2001:db8::7'],
    ['Match Host 203.0.113.7', 'host', '203.0.113.7'],
    ['Match User root', 'user', 'root'],
  ])('REFUSES when the tunnel is on only under "%s"', async (_block, key, value) => {
    const answer = (args: readonly string[]): string =>
      sshdT({ ports: [22, 2222], tunnel: part(args, key) === value ? 'yes' : 'no' })
    const { deps } = fake({ answer })
    expect(await probeSshd({ fromCidrs: SOURCES }, deps)).toMatchObject({ ok: false, problem: 'tunnel_permitted' })
    // Control: the same machine without the block is accepted.
    const clean = fake({ answer: () => sshdT({ ports: [22, 2222] }) })
    expect(await probeSshd({ fromCidrs: SOURCES }, clean.deps)).toMatchObject({ ok: true })
  })

  it('asks about an address sshd listens on that no interface has, on top of the interface addresses', async () => {
    const { deps, calls } = fake({ answer: () => sshdT({ listen: ['198.51.100.5', '127.0.0.1', '[2001:db8::99]'] }) })
    expect(await probeSshd({ fromCidrs: SOURCES }, deps)).toMatchObject({ ok: true })
    // Two sources, two interface addresses and two listen addresses (the loopback one is not asked about), one port.
    expect(queries(calls)).toHaveLength(8)
    expect([...new Set(queries(calls).map((c) => part(c.args, 'laddr')))].sort()).toEqual([
      '192.0.2.10',
      '198.51.100.5',
      '2001:db8::10',
      '2001:db8::99',
    ])
  })

  it('REFUSES when the tunnel is on only under a Match LocalAddress block for such a listen address', async () => {
    const answer = (args: readonly string[]): string =>
      sshdT({ listen: ['198.51.100.5'], tunnel: part(args, 'laddr') === '198.51.100.5' ? 'yes' : 'no' })
    const { deps } = fake({ answer })
    expect(await probeSshd({ fromCidrs: SOURCES }, deps)).toMatchObject({ ok: false, problem: 'tunnel_permitted' })
  })

  it('counts the listen addresses towards the limit', async () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ address: '192.0.2.' + (i + 1), internal: false }))
    // 2 sources x (15 interface + 2 listen addresses) x 2 ports = 68.
    const over = fake({ interfaces: many, answer: () => sshdT({ ports: [22, 2222], listen: ['198.51.100.5', '198.51.100.6'] }) })
    expect(await probeSshd({ fromCidrs: SOURCES }, over.deps)).toMatchObject({ ok: false, problem: 'sshd_config_unknown' })
    expect(queries(over.calls)).toHaveLength(1)
  })

  it('reads the keys file setting against the home of the user database', async () => {
    const own = { answer: () => sshdT({ keysFile: '/root/.ssh/authorized_keys' }) }
    expect(await probeSshd({ fromCidrs: SOURCES }, fake({ ...own }).deps)).toMatchObject({ ok: true, keysFiles: ['authorized_keys'] })
    const other = { answer: () => sshdT({ keysFile: '/home/marveen/.ssh/authorized_keys' }) }
    expect(await probeSshd({ fromCidrs: SOURCES }, fake({ ...other }).deps)).toMatchObject({
      ok: false,
      problem: 'authorized_keys_path_unsupported',
    })
    expect(await probeSshd({ fromCidrs: SOURCES }, fake({ home: '/srv/root', ...own }).deps)).toMatchObject({
      ok: false,
      problem: 'authorized_keys_path_unsupported',
    })
  })

  it('refuses when the machine has no address a pinned source could reach, and asks nothing', async () => {
    const { deps, calls } = fake({
      interfaces: [
        { address: '127.0.0.1', internal: true },
        { address: 'fe80::1', internal: false },
      ],
    })
    expect(await probeSshd({ fromCidrs: SOURCES }, deps)).toMatchObject({ ok: false, problem: 'sshd_config_unknown' })
    expect(queries(calls)).toHaveLength(0)
  })

  it('refuses when there is no pinned source, and asks nothing', async () => {
    const { deps, calls } = fake()
    expect(await probeSshd({ fromCidrs: [] }, deps)).toMatchObject({ ok: false, problem: 'sshd_config_unknown' })
    expect(queries(calls)).toHaveLength(0)
  })

  it('refuses rather than ask about more connections than the limit', async () => {
    expect(SSHD_PROBE_MAX_QUERIES).toBe(64)
    const many = Array.from({ length: 17 }, (_, i) => ({ address: '192.0.2.' + (i + 1), internal: false }))
    // 2 sources x 17 addresses x 2 ports = 68.
    const over = fake({ interfaces: many, answer: () => sshdT({ ports: [22, 2222] }) })
    expect(await probeSshd({ fromCidrs: SOURCES }, over.deps)).toMatchObject({ ok: false, problem: 'sshd_config_unknown' })
    expect(queries(over.calls)).toHaveLength(1)
    // 2 x 16 x 2 = 64 is still asked.
    const at = fake({ interfaces: many.slice(0, 16), answer: () => sshdT({ ports: [22, 2222] }) })
    expect(await probeSshd({ fromCidrs: SOURCES }, at.deps)).toMatchObject({ ok: true })
    expect(queries(at.calls)).toHaveLength(64)
  })

  it('refuses when UseDNS is on', async () => {
    const { deps } = fake({ answer: () => sshdT({ usedns: 'yes' }) })
    expect(await probeSshd({ fromCidrs: SOURCES }, deps)).toMatchObject({ ok: false, problem: 'sshd_usedns_enabled' })
  })
})
