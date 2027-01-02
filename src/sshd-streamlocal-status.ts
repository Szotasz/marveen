// BRIDGESSHDSTREAMLOCAL1207: does sshd still let this install's user open a unix-socket listener (a remote
// `ssh -R /path:...` forward)? The installer closes it with a root step (scripts/sshd-streamlocal-lock.sh); an install
// made before that step has no such drop-in, and update.sh runs without root, so it can only say what to run. This
// answers that question without root, with the support code's own non-root reading of sshd
// (support-access-sshd-run.ts, support-access-sshd-nonroot.ts): a throwaway host key for `sshd -T`, the same answer
// for `-f /etc/ssh/sshd_config`, every Include readable, and a running listener that read the files after their last
// change. Without that proof the answer is `unknown`, never `closed`. On macOS (BRIDGESSHDSTREAMLOCALMAC1207) there is
// no listener process: launchd starts a fresh sshd per connection, so the proof is the four launchd checks of
// support-access-sshd-darwin.ts, and a drop-in is never "not read yet" (measured in a VM). There the drop-in matches a
// local group of the script's own, so its record is checked too, and sshd is asked about every name of the account.
//
//   none     no sshd on this machine, a Mac with nothing listening on port 22 (Remote Login off), or a system other
//            than Linux and macOS: nothing to say
//   closed   sshd's effective AllowStreamLocalForwarding for this user is local or no, and the listener runs with it
//   open     it is yes/all/remote, or the files say local but the running listener has not read them yet
//   unknown  sshd could not be asked, or its answer cannot be proven to be the one the listener uses
//   placed   unknown as above, but this user's drop-in from scripts/sshd-streamlocal-lock.sh is in place, readable and
//            letter for letter the script's text. The root step proved the effective value when it wrote it, so the
//            hint stays silent: a file in sshd_config.d that only root can read makes every non-root `sshd -T` fail
//            (measured, 9.6p1), and the hint would otherwise repeat on every update after the step was run.
import { join } from 'node:path'
import { checkDaemon, pidfileOf, SSHD_MAIN_CONFIG, walkIncludes } from './support-access-sshd-nonroot.js'
import { NETSTAT_PROGRAM } from './support-access-sshd-darwin.js'
import { askDarwinDaemon, SSH_KEYGEN_PROGRAM, SSHD_PROBE_TIMEOUT_MS, SSHD_PROGRAM, type SshdProbeDeps } from './support-access-sshd-run.js'

export type StreamLocalStatus = 'none' | 'closed' | 'open' | 'unknown' | 'placed'

/** The addresses asked about, as in scripts/sshd-streamlocal-lock.sh: a local one and an outside (TEST-NET) one. */
export const STREAMLOCAL_ASK_ADDRESSES: readonly string[] = ['127.0.0.1', '198.51.100.7']
const CLOSED_VALUES = new Set(['local', 'no'])
const ID_PROGRAM = '/usr/bin/id'
const DSCL_PROGRAM = '/usr/bin/dscl'
const DSMEMBERUTIL_PROGRAM = '/usr/bin/dsmemberutil'
const USER_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}$/

/** Where scripts/sshd-streamlocal-lock.sh writes the drop-in for a user. */
export function lockDropInPath(user: string): string {
  return `/etc/ssh/sshd_config.d/00-marveen-streamlocal-${user}.conf`
}

/** The group scripts/sshd-streamlocal-lock.sh makes on macOS for the user with this uid. */
export function lockGroupName(uid: string): string {
  return `_marveen_sl_${uid}`
}

/** What the script writes into the group's RealName: the group is its own. */
export const LOCK_GROUP_MARK = 'Marveen-sshd-streamlocal'

/** The drop-in scripts/sshd-streamlocal-lock.sh writes, byte for byte (pinned against the script by a test). `who` is
 * `User <name>`, on macOS `Group <lockGroupName>`. */
export function lockDropInText(who: string): string {
  return (
    '# Marveen installer (scripts/sshd-streamlocal-lock.sh, BRIDGESSHDSTREAMLOCAL1207): the installer user may not\n' +
    '# open a unix-socket listener here through sshd. Remove only together with the Marveen install.\n' +
    `Match ${who}\n` +
    '    AllowStreamLocalForwarding local\n' +
    'Match all\n'
  )
}

/** macOS `netstat -an`: does anything listen on port 22, on any address? (which listener it is, darwinListenersCheck asks) */
function listensOnPort22(netstat: string): boolean {
  return netstat.split('\n').some((line) => {
    const cols = line.trim().split(/\s+/)
    return cols[5] === 'LISTEN' && /[.:]22$/.test(cols[3])
  })
}

/** One program's standard output, or null when it failed. */
async function said(deps: Deps, file: string, args: readonly string[]): Promise<string | null> {
  const r = await deps.run(file, args, SSHD_PROBE_TIMEOUT_MS)
  return r.code === 0 ? r.stdout.replace(/\n+$/, '') : null
}

/** macOS: the script's own group for this user, with the user as its only member; else null. The same questions as
 * grp_state in the script. */
async function ownGroup(deps: Deps): Promise<string | null> {
  const uid = await said(deps, ID_PROGRAM, ['-u', '--', deps.user.name])
  if (uid === null || !/^\d+$/.test(uid)) return null
  const group = lockGroupName(uid)
  const get = (key: string) => said(deps, DSCL_PROGRAM, ['.', '-read', `/Groups/${group}`, key])
  const guid = await said(deps, DSMEMBERUTIL_PROGRAM, ['getuuid', '-U', deps.user.name])
  if (guid === null || guid === '') return null
  if ((await get('RealName')) !== `RealName: ${LOCK_GROUP_MARK}`) return null
  if ((await get('GroupMembership')) !== `GroupMembership: ${deps.user.name}`) return null
  if ((await get('GroupMembers')) !== `GroupMembers: ${guid}`) return null
  if ((await get('NestedGroups'))?.startsWith('NestedGroups:')) return null
  return group
}

/** macOS: the names to ask about: the short name and its upper case always, the others when they lead to this account
 * (sshd answers with the open default for a name it does not know). */
async function askedNames(deps: Deps): Promise<string[] | null> {
  const names = accountNames(deps.user.name, await said(deps, DSCL_PROGRAM, ['/Search', '-read', `/Users/${deps.user.name}`, 'RecordName', 'RealName']))
  const uid = await said(deps, ID_PROGRAM, ['-u', '--', deps.user.name])
  if (names === null || uid === null) return null
  const out = names.slice(0, 1)
  for (const name of names.slice(1)) {
    // sshd -C splits at commas: a name with one cannot be asked about (the script says the same).
    if (name.includes(',')) continue
    if (name === deps.user.name.toUpperCase() || (await said(deps, ID_PROGRAM, ['-u', '--', name])) === uid) out.push(name)
  }
  return out
}

/** macOS: every name the account is known by (mac_names in the script): dscl prints one value on the key's line, and
 * values with a space in them on lines of their own. null when they cannot be read. */
export function accountNames(user: string, dscl: string | null): string[] | null {
  if (dscl === null || dscl === '') return null
  const names = [user, user.toUpperCase()]
  let on = false
  for (const line of dscl.split('\n')) {
    const key = /^(RecordName|RealName):\s*(.*)$/.exec(line)
    if (key !== null) {
      on = true
      names.push(...(key[1] === 'RecordName' ? key[2].split(/\s+/) : [key[2]]))
    } else if (on && line.startsWith(' ')) names.push(line.slice(1))
    else on = false
  }
  return [...new Set(names.filter((n) => n !== ''))]
}

/** This user's drop-in is in place and exactly the script's text; on macOS with its group as well. Never throws. */
async function ownDropInIntact(deps: Deps): Promise<boolean> {
  try {
    if (!USER_NAME.test(deps.user.name)) return false
    const read = deps.fs.readText(lockDropInPath(deps.user.name), 4096)
    if (read.kind !== 'ok') return false
    if (deps.platform !== 'darwin') return read.text === lockDropInText(`User ${deps.user.name}`)
    const group = await ownGroup(deps)
    return group !== null && read.text === lockDropInText(`Group ${group}`)
  } catch {
    return false
  }
}

/** The first `allowstreamlocalforwarding` value of a `sshd -T` answer, lower case, or null. */
export function streamLocalValue(sshdT: string): string | null {
  for (const raw of sshdT.split('\n')) {
    const m = /^allowstreamlocalforwarding\s+(\S+)\s*$/i.exec(raw.trim())
    if (m !== null) return m[1].toLowerCase()
  }
  return null
}

type Deps = Pick<SshdProbeDeps, 'run' | 'user' | 'makePrivateDir' | 'removeDir' | 'fs' | 'platform'>

/** Never rejects: anything that goes wrong is `unknown`. */
export async function streamLocalStatus(deps: Deps): Promise<StreamLocalStatus> {
  let status: StreamLocalStatus
  try {
    status = await ask(deps)
  } catch {
    status = 'unknown'
  }
  // Only an unprovable answer is softened; open stays open (also a drop-in the listener has not read yet).
  return status === 'unknown' && (await ownDropInIntact(deps)) ? 'placed' : status
}

async function ask(deps: Deps): Promise<StreamLocalStatus> {
  const mac = deps.platform === 'darwin'
  if (deps.platform !== 'linux' && !mac) return 'none'
  const version = await deps.run(SSHD_PROGRAM, ['-V'], SSHD_PROBE_TIMEOUT_MS)
  if (version.code === null) return 'none'
  if (mac) {
    // Every Mac ships sshd; with Remote Login off nothing listens, and an update need not talk about it.
    const net = await deps.run(NETSTAT_PROGRAM, ['-an'], SSHD_PROBE_TIMEOUT_MS)
    if (net.code === 0 && !listensOnPort22(net.stdout)) return 'none'
  }
  if (!USER_NAME.test(deps.user.name)) return 'unknown'
  let names: string[] | null = [deps.user.name]
  if (mac) {
    names = await askedNames(deps)
    if (names === null) return 'unknown'
  }
  let keyDir: string | null = null
  try {
    let hostKeyArgs: string[] = []
    if (!deps.user.isRoot) {
      keyDir = deps.makePrivateDir()
      const keyPath = join(keyDir, 'probe_host_key')
      const made = await deps.run(SSH_KEYGEN_PROGRAM, ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath], SSHD_PROBE_TIMEOUT_MS)
      if (made.code !== 0) return 'unknown'
      hostKeyArgs = ['-h', keyPath]
    }
    const query = async (name: string, addr: string, extra: readonly string[] = []): Promise<string | null> => {
      const out = await deps.run(
        SSHD_PROGRAM,
        ['-T', ...hostKeyArgs, ...extra, '-C', `user=${name},host=localhost,addr=${addr}`],
        SSHD_PROBE_TIMEOUT_MS,
      )
      return out.code === 0 ? out.stdout : null
    }
    const answers: string[] = []
    for (const name of names) {
      for (const addr of STREAMLOCAL_ASK_ADDRESSES) {
        const text = await query(name, addr)
        if (text === null) return 'unknown'
        answers.push(text)
      }
    }
    if (!deps.user.isRoot) {
      // The non-root proof (support-access-sshd-nonroot.ts B1-B3): the same answer for the named main file, every
      // Include readable, the listener a plain /usr/sbin/sshd that read everything after its last change.
      if ((await query(names[0], STREAMLOCAL_ASK_ADDRESSES[0], ['-f', SSHD_MAIN_CONFIG])) !== answers[0]) return 'unknown'
    }
    const walk = walkIncludes(deps.fs)
    if (!walk.ok) return 'unknown'
    const values = answers.map(streamLocalValue)
    if (values.some((v) => v === null)) return 'unknown'
    if (values.some((v) => !CLOSED_VALUES.has(v as string))) return 'open'
    if (mac) {
      if (!(await askDarwinDaemon(deps, walk.files)).ok) return 'unknown'
      // The script's drop-in without its group in order is not the script's work any more; a machine closed by its
      // owner's own lines has no such drop-in, and there sshd's answer is enough.
      const ours = deps.fs.readText(lockDropInPath(deps.user.name), 4096).kind !== 'missing'
      return !ours || (await ownDropInIntact(deps)) ? 'closed' : 'unknown'
    }
    const daemon = checkDaemon(deps.fs, pidfileOf(answers[0]), walk.files)
    if (daemon.ok) return 'closed'
    // The files close it, the running listener has not read them: open until a reload.
    return daemon.problem === 'sshd_reload_pending' ? 'open' : 'unknown'
  } finally {
    if (keyDir !== null) deps.removeDir(keyDir)
  }
}
