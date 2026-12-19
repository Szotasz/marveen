// Bridge pairing from the dashboard (AUTHPLAN1 #2).
//
// Orchestrates one enrollment: validate the pasted public-key line, write the
// restricted authorized_keys entry (remote-enroll-core/fs -- the SAME logic
// the remote-access-enroll CLI uses, not a second implementation), mint a
// per-device dashboard key, and build the connection bundle.
//
// The NEW bundle embeds the freshly minted device key in the bundle's
// dashboardToken field instead of the shared dashboard token. The Bridge just
// presents it as a Bearer -- wire-compatible -- but revocation now means
// something: dropping THIS key cuts THIS device only. Old bundles carrying the
// shared token keep working unchanged (backward compatibility is not
// negotiable); they simply do not gain per-device revocation.
//
// Re-pairing the same device (same marveen-remote:<uuid>) REPLACES both sides:
// the authorized_keys line (merge-by-id, existing behavior) and the device key
// (the old row is revoked, a fresh key is minted) -- so a device never
// accumulates keys.
//
// ssh-keyscan runs ASYNC (execFile, not execFileSync): this code runs inside
// the dashboard's event loop, and a 5-15s blocking keyscan would freeze every
// request in flight.

import { readFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { hostname, userInfo, networkInterfaces } from 'node:os'
import { resolveSshDir as resolveSshDirShared, sshDirOverride } from '../ssh-dir.js'
import { logger } from '../logger.js'
import { WEB_PORT } from '../config.js'
import {
  validatePublicKeyLine,
  buildRestrictedLine,
  buildBundle,
  encodeBundle,
  resolveHostKey,
  RemoteEnrollError,
} from '../remote-enroll-core.js'
import { enrollAuthorizedKey, removeEnrolledKey, type EnrollResult } from '../remote-enroll-fs.js'
import { findDeviceKeyByInstallId, mintBridgeDeviceKey } from './auth-device-keys.js'
import { bridgeListenLimit } from '../bridge-listen-limit.js'

export { RemoteEnrollError }

export interface BridgeEnrollInput {
  /** The pasted `ssh-ed25519 <base64> marveen-remote:<uuid>` line. */
  keyLine: string
  /** Display name for the device key (shown in the device-key list). */
  name: string
  /** Optional host override; defaults to the primary non-loopback IPv4. */
  host?: string
  /** Optional SSH port override; defaults to 22. */
  sshPort?: number
}

export interface BridgeEnrollDeps {
  /** .ssh directory to write into. Injectable so tests and isolated e2e
   *  instances never touch the real ~/.ssh. */
  sshDir: string
  /** Async ssh-keyscan against loopback; resolves to stdout or null. */
  keyscan: () => Promise<string | null>
  /** File reader for the host-key candidate paths. */
  readFile: (path: string) => string | null
  /** What `sshd -V` printed, for the listen-limit decision; the real sshd when left out. */
  sshdVersionText?: () => Promise<string | null>
}

export interface BridgeEnrollOutcome {
  action: EnrollResult['action']
  warnings: string[]
  installId: string
  deviceKeyId: number
  /** True when a previous key for the same installId was revoked (re-pair). */
  replacedDeviceKey: boolean
  host: string
  hostKeySource: string
  /** The encoded connection bundle -- contains the raw device key, disclosed
   *  exactly once here. */
  bundle: string
}

// The seam and the resolution rule now live in ONE module (src/ssh-dir.ts,
// ENROLL813). This file used to own the canonical copy -- which
// bridge-service-ports.ts had duplicated byte-for-byte and the CLI had not.
// Re-exported here so the three existing importers (security.ts,
// bridge-service-ports.ts, auth.ts) keep reading the seam where they always did.
export { sshDirOverride }

/** Shared resolver plus this module's own loud notice. Under a test runner with
 * no MARVEEN_SSH_DIR this THROWS instead of returning the real ~/.ssh: the
 * enroll route calls bridgeEnroll() WITHOUT deps, so a silent fallback here is
 * exactly how a green test enrolled real keys for weeks (ENROLL813). */
function resolveSshDir(): string {
  return resolveSshDirShared((sshDir) => {
    logger.warn({ sshDir }, 'MARVEEN_SSH_DIR override active -- authorized_keys writes are redirected (test seam; must be unset in production)')
  })
}

export function defaultBridgeEnrollDeps(): BridgeEnrollDeps {
  return {
    sshDir: resolveSshDir(),
    readFile: (path) => {
      try {
        return readFileSync(path, 'utf8')
      } catch {
        return null
      }
    },
    keyscan: () =>
      new Promise((resolve) => {
        execFile(
          'ssh-keyscan',
          ['-T', '5', '-t', 'ed25519', '127.0.0.1'],
          { encoding: 'utf8', timeout: 15000 },
          (err, stdout) => resolve(err ? null : stdout),
        )
      }),
  }
}

/** True for the CGNAT range 100.64.0.0/10, which Tailscale uses for tailnet
 * addresses. Second octet 64..127; 100.63.x and 100.128.x are OUTSIDE. */
export function isTailnetIPv4(addr: string): boolean {
  const m = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(addr)
  if (!m) return false
  const second = Number(m[1])
  return second >= 64 && second <= 127
}

/** True for a ZeroTier virtual interface name. Unlike Tailscale, ZeroTier has
 * no fixed, dedicated IP range -- its auto-assign pool is an ordinary RFC1918
 * /24 (eg the elvis-marveen network measured 2026-11-03: 10.76.163.0/24),
 * indistinguishable by address alone from a real LAN, so address shape can't
 * identify it. The interface name can: the ZeroTier driver always names the
 * device "zt" + a lowercase alphanumeric id (Linux eg "ztdiyqolon"), a
 * pattern no real LAN NIC or other VPN interface uses. */
export function isZeroTierIfaceName(name: string): boolean {
  return /^zt[0-9a-z]{6,}$/i.test(name)
}

/** Pick the default enroll host from an interface map. The Bridge exists for
 * REMOTE access, so a LAN address is a structurally wrong default: the first
 * non-loopback IPv4 in interface order used to win (BRIDGEHOST1: en0's
 * 192.168.x beat utun4's tailnet address, and the bundle died the moment the
 * laptop left the home network). Prefer the first tailnet (CGNAT) address
 * when one exists, in any interface; else the first IPv4 on a ZeroTier
 * interface; else the pre-existing first-IPv4 behavior, so hosts without
 * either VPN see no change. Pure over
 * the interface map so the order-sensitive cases are unit-testable. */
export interface EnrollIfaceInfo {
  address: string
  family: string | number
  internal: boolean
}

export function selectEnrollHost(
  ifaces: Record<string, EnrollIfaceInfo[] | undefined>,
): string | null {
  // Three tiers, each the first match in interface order: tailnet, then
  // ZeroTier, then any IPv4. The tailnet MUST win over ZeroTier regardless of
  // order: interface order follows device creation and can flip between
  // reboots, and a Bridge device on the tailnet but not on that ZeroTier
  // network would get an unreachable bundle (the BRIDGEHOST1 failure). So a
  // host with Tailscale sees exactly the pre-ZeroTier behavior.
  let zerotierAddr: string | null = null
  let first: string | null = null
  for (const name of Object.keys(ifaces)) {
    const zerotier = isZeroTierIfaceName(name)
    for (const info of ifaces[name] ?? []) {
      const family = info.family as string | number
      if ((family === 'IPv4' || family === 4) && !info.internal) {
        if (isTailnetIPv4(info.address)) return info.address
        if (zerotier && zerotierAddr === null) zerotierAddr = info.address
        if (first === null) first = info.address
      }
    }
  }
  return zerotierAddr ?? first
}

/** Best-effort default host of this machine: tailnet/ZeroTier-preferred,
 * else the first non-loopback IPv4. */
function primaryIPv4(): string | null {
  return selectEnrollHost(networkInterfaces())
}

export async function bridgeEnroll(
  input: BridgeEnrollInput,
  deps: BridgeEnrollDeps = defaultBridgeEnrollDeps(),
): Promise<BridgeEnrollOutcome> {
  const parsed = validatePublicKeyLine(input.keyLine)
  // DESKTOPPAIR1207: a key paired as a desktop machine must not be turned into a full Bridge key by a paste.
  if (findDeviceKeyByInstallId(parsed.installId)?.scope === 'desktop') {
    throw new RemoteEnrollError('this key is paired as a desktop machine; a Bridge needs its own key', 'install_id_in_use')
  }

  // Resolve the host key FIRST: a bundle without one is unusable by the
  // consuming side, and failing before any write keeps the operation atomic
  // from the operator's point of view (nothing to clean up on error).
  const keyscanOutput = await deps.keyscan()
  const resolved = resolveHostKey({
    readFile: deps.readFile,
    keyscan: () => keyscanOutput,
  })
  if (resolved === null) {
    throw new RemoteEnrollError(
      "could not obtain this machine's ssh-ed25519 host key; ensure the SSH server is running (macOS: System Settings > General > Sharing > Remote Login)",
      'host_key_missing',
    )
  }

  const listen = await bridgeListenLimit(deps.sshdVersionText)
  const enrollResult = await enrollAuthorizedKey({
    sshDir: deps.sshDir,
    // permitopen must target the actual dashboard port, not a hardcoded 3420
    // (INSTUX1) -- the tunnel opens exactly this endpoint.
    restrictedLine: buildRestrictedLine(parsed, WEB_PORT, listen.listenLimit),
    installId: parsed.installId,
  })
  if (listen.warning !== null) {
    logger.warn(listen.warning)
    enrollResult.warnings.push(listen.warning)
  }

  // Replace-by-id on the device-key side too: a re-paired device must not
  // keep its previous (possibly lost) key alive.
  const { minted, replaced } = mintBridgeDeviceKey(input.name, parsed.installId)

  const host = input.host ?? primaryIPv4() ?? hostname()
  const bundle = encodeBundle(
    buildBundle({
      displayName: hostname(),
      host,
      sshPort: input.sshPort ?? 22,
      sshUser: userInfo().username,
      installId: parsed.installId,
      hostKey: resolved.body,
      dashboardToken: minted.key,
      webPort: WEB_PORT,
    }),
  )

  return {
    action: enrollResult.action,
    warnings: enrollResult.warnings,
    installId: parsed.installId,
    deviceKeyId: minted.id,
    replacedDeviceKey: replaced,
    host,
    hostKeySource: resolved.source,
    bundle,
  }
}

/**
 * Revoke the SSH side of a Bridge pairing: drop the authorized_keys line for
 * the installId. Called by the device-key DELETE endpoint for keys that carry
 * an install_id; idempotent (removed:false when the line is already gone).
 */
export async function removeBridgeSshAccess(
  installId: string,
  deps?: Pick<BridgeEnrollDeps, 'sshDir'>,
): Promise<boolean> {
  const sshDir = deps?.sshDir ?? resolveSshDir()
  const result = await removeEnrolledKey({ sshDir, installId })
  return result.removed
}
