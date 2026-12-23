// BRIDGESSHDSTREAMLOCAL1207: does sshd still let this install's user open a unix-socket listener (a remote
// `ssh -R /path:...` forward)? The installer closes it with a root step (scripts/sshd-streamlocal-lock.sh); an install
// made before that step has no such drop-in, and update.sh runs without root, so it can only say what to run. This
// answers that question without root, with the support code's own non-root reading of sshd
// (support-access-sshd-run.ts, support-access-sshd-nonroot.ts): a throwaway host key for `sshd -T`, the same answer
// for `-f /etc/ssh/sshd_config`, every Include readable, and a running listener that read the files after their last
// change. Without that proof the answer is `unknown`, never `closed`. On macOS (BRIDGESSHDSTREAMLOCALMAC1207) there is
// no listener process: launchd starts a fresh sshd per connection, so the proof is the four launchd checks of
// support-access-sshd-darwin.ts, and a drop-in is never "not read yet" (measured in a VM).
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
import { darwinPort22Listeners, NETSTAT_PROGRAM } from './support-access-sshd-darwin.js'
import { askDarwinDaemon, SSH_KEYGEN_PROGRAM, SSHD_PROBE_TIMEOUT_MS, SSHD_PROGRAM, type SshdProbeDeps } from './support-access-sshd-run.js'

export type StreamLocalStatus = 'none' | 'closed' | 'open' | 'unknown' | 'placed'

/** The addresses asked about, as in scripts/sshd-streamlocal-lock.sh: a local one and an outside (TEST-NET) one. */
export const STREAMLOCAL_ASK_ADDRESSES: readonly string[] = ['127.0.0.1', '198.51.100.7']
const CLOSED_VALUES = new Set(['local', 'no'])
const USER_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}$/

/** Where scripts/sshd-streamlocal-lock.sh writes the drop-in for a user. */
export function lockDropInPath(user: string): string {
  return `/etc/ssh/sshd_config.d/00-marveen-streamlocal-${user}.conf`
}

/** The drop-in scripts/sshd-streamlocal-lock.sh writes for a user, byte for byte (pinned against the script by a test). */
export function lockDropInText(user: string): string {
  return (
    '# Marveen installer (scripts/sshd-streamlocal-lock.sh, BRIDGESSHDSTREAMLOCAL1207): the installer user may not\n' +
    '# open a unix-socket listener here through sshd. Remove only together with the Marveen install.\n' +
    `Match User ${user}\n` +
    '    AllowStreamLocalForwarding local\n' +
    'Match all\n'
  )
}

/** This user's drop-in is in place and exactly the script's text. Never throws. */
function ownDropInIntact(deps: Deps): boolean {
  try {
    if (!USER_NAME.test(deps.user.name)) return false
    const read = deps.fs.readText(lockDropInPath(deps.user.name), 4096)
    return read.kind === 'ok' && read.text === lockDropInText(deps.user.name)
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
  return status === 'unknown' && ownDropInIntact(deps) ? 'placed' : status
}

async function ask(deps: Deps): Promise<StreamLocalStatus> {
  const mac = deps.platform === 'darwin'
  if (deps.platform !== 'linux' && !mac) return 'none'
  const version = await deps.run(SSHD_PROGRAM, ['-V'], SSHD_PROBE_TIMEOUT_MS)
  if (version.code === null) return 'none'
  if (mac) {
    // Every Mac ships sshd; with Remote Login off nothing listens, and an update need not talk about it.
    const net = await deps.run(NETSTAT_PROGRAM, ['-an'], SSHD_PROBE_TIMEOUT_MS)
    if (net.code === 0 && darwinPort22Listeners(net.stdout)?.length === 0) return 'none'
  }
  if (!USER_NAME.test(deps.user.name)) return 'unknown'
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
    const query = async (addr: string, extra: readonly string[] = []): Promise<string | null> => {
      const out = await deps.run(
        SSHD_PROGRAM,
        ['-T', ...hostKeyArgs, ...extra, '-C', `user=${deps.user.name},host=localhost,addr=${addr}`],
        SSHD_PROBE_TIMEOUT_MS,
      )
      return out.code === 0 ? out.stdout : null
    }
    const answers: string[] = []
    for (const addr of STREAMLOCAL_ASK_ADDRESSES) {
      const text = await query(addr)
      if (text === null) return 'unknown'
      answers.push(text)
    }
    if (!deps.user.isRoot) {
      // The non-root proof (support-access-sshd-nonroot.ts B1-B3): the same answer for the named main file, every
      // Include readable, the listener a plain /usr/sbin/sshd that read everything after its last change.
      if ((await query(STREAMLOCAL_ASK_ADDRESSES[0], ['-f', SSHD_MAIN_CONFIG])) !== answers[0]) return 'unknown'
    }
    const walk = walkIncludes(deps.fs)
    if (!walk.ok) return 'unknown'
    const values = answers.map(streamLocalValue)
    if (values.some((v) => v === null)) return 'unknown'
    if (values.some((v) => !CLOSED_VALUES.has(v as string))) return 'open'
    if (mac) return (await askDarwinDaemon(deps, walk.files)).ok ? 'closed' : 'unknown'
    const daemon = checkDaemon(deps.fs, pidfileOf(answers[0]), walk.files)
    if (daemon.ok) return 'closed'
    // The files close it, the running listener has not read them: open until a reload.
    return daemon.problem === 'sshd_reload_pending' ? 'open' : 'unknown'
  } finally {
    if (keyDir !== null) deps.removeDir(keyDir)
  }
}
