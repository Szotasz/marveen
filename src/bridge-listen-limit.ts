// The listen limit on the Bridge's enrolled key lines.
//
// The enrolled line carries `permitlisten="127.0.0.1:1"` (remote-enroll-core.ts)
// when this machine's sshd knows the option. An sshd older than 7.8 drops a
// line that carries it, and the device could not log in at all, so there the
// line keeps its old shape and the log says why. The version is read the way
// the support code reads it: `sshd -V`, or the usage text an older sshd prints
// for the unknown flag, parsed by parseSshdVersion.
//
// Lines written before this change get the limit once, when the dashboard
// starts (upgradeBridgeKeyLinesOnStart): under the same lock and atomic
// replace as every other authorized_keys writer, only when something changes,
// with a config-change ledger row for the change.
import { logConfigChange } from './db.js'
import { logger } from './logger.js'
import { permitListenSupported, PERMITLISTEN_MIN_SSHD, upgradeListenLimit } from './remote-enroll-core.js'
import { rewriteAuthorizedKeysLocked } from './remote-enroll-fs.js'
import { resolveSshDir } from './ssh-dir.js'
import { parseSshdVersion } from './support-access-sshd.js'
import { createSshdProbeDeps, SSHD_PROBE_TIMEOUT_MS, SSHD_PROGRAM, type SshdProbeDeps } from './support-access-sshd-run.js'

export interface ListenLimitDecision {
  listenLimit: boolean
  /** Set when the decision deserves a line in the log or the CLI output. */
  warning: string | null
}

const FLOOR = `${PERMITLISTEN_MIN_SSHD.major}.${PERMITLISTEN_MIN_SSHD.minor}`

/** Decide from what `sshd -V` printed (null: sshd could not be run). */
export function decideListenLimit(versionText: string | null): ListenLimitDecision {
  const version = versionText === null ? null : parseSshdVersion(versionText)
  if (version === null) {
    return {
      listenLimit: true,
      warning:
        `could not read the sshd version (${SSHD_PROGRAM} -V); the Bridge key line carries the listen limit, ` +
        `which needs OpenSSH ${FLOOR} or newer. If a paired device cannot log in, the sshd is older than that.`,
    }
  }
  if (!permitListenSupported(version)) {
    return {
      listenLimit: false,
      warning:
        `sshd ${version.major}.${version.minor} is older than ${FLOOR} and does not know permitlisten; the Bridge ` +
        'key line keeps its old shape, without the listen limit. Update OpenSSH to close it.',
    }
  }
  return { listenLimit: true, warning: null }
}

/** Run `sshd -V` without a shell; null when it could not be started or ran out of time. */
export async function readSshdVersionText(
  run: SshdProbeDeps['run'] = createSshdProbeDeps().run,
): Promise<string | null> {
  const out = await run(SSHD_PROGRAM, ['-V'], SSHD_PROBE_TIMEOUT_MS)
  // An older sshd answers -V with "unknown option", exit code 1, and the version line in the usage text.
  return out.code === null ? null : out.stdout + '\n' + out.stderr
}

export async function bridgeListenLimit(
  versionText: () => Promise<string | null> = readSshdVersionText,
): Promise<ListenLimitDecision> {
  return decideListenLimit(await versionText())
}

export interface BridgeKeyLinesUpgrade {
  upgraded: string[]
  skipped: string[]
  wrote: boolean
  /** From the shared rewrite (e.g. a symlinked authorized_keys replaced by a regular file). */
  warnings: string[]
}

/** Add the listen limit to the lines this code wrote; nothing else changes. */
export async function upgradeBridgeKeyLines(sshDir: string): Promise<BridgeKeyLinesUpgrade> {
  const outcome = await rewriteAuthorizedKeysLocked(
    { sshDir, operation: 'add the listen limit to the Bridge key lines in', preserveBytes: true },
    (existing) => {
      const result = upgradeListenLimit(existing)
      return { content: result.upgraded.length > 0 ? result.content : null, result }
    },
  )
  return {
    upgraded: outcome.result.upgraded,
    skipped: outcome.result.skipped,
    wrote: outcome.wrote,
    warnings: outcome.warnings,
  }
}

/**
 * The start-up step: decide, rewrite, and leave a trace of what changed. On an
 * sshd too old for the option nothing is touched. Never throws.
 */
export async function upgradeBridgeKeyLinesOnStart(
  deps: { sshDir?: string; versionText?: () => Promise<string | null> } = {},
): Promise<BridgeKeyLinesUpgrade | null> {
  try {
    const decision = await bridgeListenLimit(deps.versionText)
    if (decision.warning !== null) logger.warn(decision.warning)
    if (!decision.listenLimit) return null
    const result = await upgradeBridgeKeyLines(deps.sshDir ?? resolveSshDir())
    for (const w of result.warnings) logger.warn(`Bridge key line upgrade: ${w}`)
    if (result.skipped.length > 0) {
      logger.warn(
        { installIds: result.skipped },
        'Bridge key lines NOT updated: their options field was edited by hand, so they did not get the listen limit ' +
          'and may still let the key open remote forwards on this machine. Check these lines in authorized_keys, or ' +
          're-pair the devices to get the current line.',
      )
    }
    if (result.wrote) {
      logConfigChange('security.bridge_listen_limit', null, `listen limit added: ${result.upgraded.join(',')}`, 'system')
      logger.info({ installIds: result.upgraded }, 'Bridge key lines got the listen limit')
    }
    return result
  } catch (err) {
    logger.error({ err }, 'Bridge key line upgrade failed')
    return null
  }
}
