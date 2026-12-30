// Server-side Bridge device-key issuance (BRIDGEINSTKEY1020).
//
// The remote installer pairs the Bridge it installs from on the server itself
// (remote-enroll), and later backfills the bundle's dashboard credential once
// the service is up. Both paths used to hand out the SHARED dashboard token:
// such a device is missing from the device-key list, so it cannot be revoked
// from the dashboard, and revoking it by hand still leaves the token valid.
//
// The dashboard's own pairing path never had that gap: it mints a per-device
// key bound to the marveen-remote:<uuid> install id. This module gives the
// server-side CLIs the same thing, through the SAME mint (mintBridgeDeviceKey),
// so a device is listed and revocable however it was paired.
//
// Pure decisions live here (testable without a CLI process); the scripts own
// argv, the real database and the real ~/.ssh.

import { dashboardTokenDecision, isInstallId, removeAuthorizedKey } from './remote-enroll-core.js'
import { DEVICE_NAME_RE, type MintedDeviceKey } from './web/auth-device-keys.js'
import { agentTextLang, type AgentTextLang } from './web/agent-text-lang.js'
import { notifyOwnerOutcome, type OwnerNoticeOutcome } from './notify.js'

/** Marker lines around the raw key on stdout (the installer parses them). */
export const DEVICE_KEY_BEGIN = '----- BEGIN DEVICE KEY -----'
export const DEVICE_KEY_END = '----- END DEVICE KEY -----'

/** The stdout line both pairing CLIs print after the secret block, or alone when the pairing failed after the device got
 *  its access: the owner's notice went out (`sent`), waits for the Gromzo channel (`queued`), or neither (`none`). Find
 *  it by this prefix: log lines may stand around it. */
export const OWNER_NOTICE_PREFIX = 'MARVEEN_OWNER_NOTICE='

export interface PairedDevice {
  installId: string
  name: string
  /** This device was paired before. */
  again: boolean
  /** It has a key of its own, so the dashboard lists it and can revoke it. */
  ownKey: boolean
}

/** What the owner is told when a command on the server pairs a device; the dashboard's own pairing says the same. */
export function devicePairedNotice(device: PairedDevice, lang: AgentTextLang = 'hu'): string {
  if (lang === 'en') {
    return (
      `🔗 Bridge pairing by a command run on the machine: "${device.name}" (${device.again ? 'paired again' : 'new device'}). ` +
      (device.ownKey
        ? "The device got its own key for the dashboard. If this wasn't you, revoke it on the Security tab."
        : 'The device got an SSH tunnel and is not in the list on the Security tab. ' +
          `If this wasn't you, delete the marveen-remote:${device.installId} line from ~/.ssh/authorized_keys on the machine that runs Marveen.`)
    )
  }
  return (
    `🔗 Bridge-párosítás a gépen futtatott paranccsal: "${device.name}" (${device.again ? 'újrapárosítás' : 'új eszköz'}). ` +
    (device.ownKey
      ? 'Az eszköz saját eszközkulcsot kapott a dashboardhoz. Ha nem te voltál, vond vissza a Biztonság fülön.'
      : 'Az eszköz SSH-alagutat kapott, a Biztonság fül listájában nem szerepel. ' +
        `Ha nem te voltál, a Marveen gépén töröld az ~/.ssh/authorized_keys fájlból a marveen-remote:${device.installId} sort.`)
  )
}

/** What the owner is told when the pairing failed after the device got its access. It names both ways to take the access
 *  away: a device paired before may still be in the list with its earlier key. */
export function pairingUnfinishedNotice(device: Pick<PairedDevice, 'installId' | 'name'>, lang: AgentTextLang = 'hu'): string {
  return lang === 'en'
    ? `⚠️ Bridge pairing by a command run on the machine: "${device.name}". The pairing did not finish, but the device already has access. ` +
        'If this was you, start the pairing again. Once you are connected, if this device is also on the Security tab marked "never used", revoke that one. ' +
        "If it wasn't you, revoke the device on the Security tab. " +
        `If it is not in the list there, delete the marveen-remote:${device.installId} line from ~/.ssh/authorized_keys on the machine that runs Marveen.`
    : `⚠️ Bridge-párosítás a gépen futtatott paranccsal: "${device.name}". A párosítás nem fejeződött be, de az eszköz már kapott hozzáférést. ` +
        'Ha te voltál, indítsd újra a párosítást. Ha már csatlakoztál, és a Biztonság fülön ez az eszköz "még nem használt" jelzéssel is ott van, azt a sort vond vissza. ' +
        'Ha nem te voltál, vond vissza az eszközt a Biztonság fülön. ' +
        `Ha ott nem szerepel, a Marveen gépén töröld az ~/.ssh/authorized_keys fájlból a marveen-remote:${device.installId} sort.`
}

export interface NoticeDeps {
  write: (text: string) => void
  notify?: (text: string) => Promise<OwnerNoticeOutcome>
  lang?: AgentTextLang
}

/** Sends the owner's notice, then prints the one line saying what became of it. Never throws for a failed send. */
async function tellOwner(notice: (lang: AgentTextLang) => string, deps: NoticeDeps): Promise<void> {
  let outcome: OwnerNoticeOutcome = 'none'
  try {
    outcome = await (deps.notify ?? notifyOwnerOutcome)(notice(deps.lang ?? agentTextLang()))
  } catch {
    // What the command did stands; the line below says that the owner was not told.
  }
  deps.write(`${OWNER_NOTICE_PREFIX}${outcome}\n`)
}

/**
 * The whole stdout of a pairing CLI: the secret block first, so a slow or failed send never costs the caller its key,
 * then the owner's notice and its line. A fresh install has no channel yet, so the notice has nowhere to go; the audit
 * line and the device list are the record then, and the key stays.
 */
export async function printThenNotify(block: string, device: PairedDevice, deps: NoticeDeps): Promise<void> {
  deps.write(block)
  await tellOwner((lang) => devicePairedNotice(device, lang), deps)
}

/** A pairing CLI's failure: the reason on stderr first, so no notice can hide it, then the owner's notice when the device
 *  got its access before the failure. The caller exits with 1 either way. */
export async function failThenNotify(
  reason: string,
  device: Pick<PairedDevice, 'installId' | 'name'> | undefined,
  deps: NoticeDeps & { writeErr: (text: string) => void },
): Promise<void> {
  deps.writeErr(`error: ${reason}\n`)
  if (device) await tellOwner((lang) => pairingUnfinishedNotice(device, lang), deps)
}

/** Where a bundle's dashboard credential comes from. */
export type BundleTokenMode = 'device' | 'shared' | 'none'

export type BundleTokenChoice =
  | { ok: true; source: 'device'; token: string; deviceKeyId: number; replaced: boolean }
  | { ok: true; source: 'shared'; token: string }
  | { ok: true; source: 'none' }
  | { ok: false; reason: string }

export interface BundleTokenDeps {
  /** The shared dashboard token (DASHBOARD_TOKEN env / store/.dashboard-token). */
  readSharedToken: () => string | null
  /** Mint this device's own key (mintBridgeDeviceKey for the parsed install id). */
  mintDeviceKey: () => { minted: MintedDeviceKey; replaced: boolean }
}

/**
 * Pick the credential a connection bundle carries.
 *
 * `device` never consults the shared token: falling back to it would hand out
 * exactly the unrevocable credential this mode exists to replace, and the
 * caller would not be able to tell. A mint failure is a failure.
 * `shared` keeps the pre-existing behavior (INSTNODE806: a missing token is a
 * hard failure, not a silent token-free bundle). `none` is the deliberate
 * token-free bundle of --no-dashboard-token.
 */
export function chooseBundleToken(mode: BundleTokenMode, deps: BundleTokenDeps): BundleTokenChoice {
  if (mode === 'device') {
    const { minted, replaced } = deps.mintDeviceKey()
    return { ok: true, source: 'device', token: minted.key, deviceKeyId: minted.id, replaced }
  }
  if (mode === 'none') return { ok: true, source: 'none' }
  const decision = dashboardTokenDecision(true, deps.readSharedToken())
  if ('ok' in decision) return { ok: false, reason: decision.reason }
  if (!decision.include) return { ok: true, source: 'none' }
  return { ok: true, source: 'shared', token: decision.token }
}

/**
 * Put the chosen credential into the bundle input: exactly the chosen token,
 * nothing else. Pure, and deliberately without access to the shared token --
 * a device choice can only ever carry the device key.
 */
export function withCredential<T extends { dashboardToken?: string }>(input: T, choice: BundleTokenChoice): T {
  const { dashboardToken: _drop, ...rest } = input
  if (choice.ok && (choice.source === 'device' || choice.source === 'shared')) {
    return { ...rest, dashboardToken: choice.token } as T
  }
  return rest as T
}

/** Default device-key name for an installer-paired Bridge. */
export function defaultDeviceName(installId: string): string {
  return `Bridge ${installId.slice(0, 8)}`
}

export type DeviceKeyRequest =
  | { ok: true; installId: string; name: string }
  | { ok: false; reason: string }

/**
 * Validate a request of the Bridge on this same machine (`bridge-local-key`). It reaches the dashboard without a
 * tunnel, so there is no authorized_keys line to check it against; whoever runs the command is already the install's
 * own user. The name is fixed, so the device list tells a local Bridge apart.
 */
export function checkLocalDeviceKeyRequest(installId: string | undefined, name: string | undefined): DeviceKeyRequest {
  const id = (installId ?? '').trim()
  if (!isInstallId(id)) return { ok: false, reason: '--install-id must be an install id (uuid v4)' }
  if (name !== undefined) return { ok: false, reason: '--name does not apply with --local: the name says that the Bridge is on this machine' }
  return { ok: true, installId: id, name: `${defaultDeviceName(id)} - local` }
}

/**
 * Validate a standalone issuance request (`bridge-device-key`).
 *
 * The install id must belong to a device ENROLLED on this machine (its
 * restricted marveen-remote:<uuid> line is in authorized_keys). A key minted
 * for an id with no SSH line would be a dashboard credential no pairing
 * explains, and the dashboard's revoke (which drops both halves by id) would
 * have nothing to pair it with.
 */
export function checkDeviceKeyRequest(
  installId: string | undefined,
  name: string | undefined,
  authorizedKeys: string | null,
): DeviceKeyRequest {
  const id = (installId ?? '').trim()
  if (!isInstallId(id)) return { ok: false, reason: '--install-id must be a marveen-remote install id (uuid v4)' }
  const chosen = (name ?? '').trim() || defaultDeviceName(id)
  if (!DEVICE_NAME_RE.test(chosen)) {
    return { ok: false, reason: '--name must be 1-64 characters: letters, digits, space, . _ -' }
  }
  if (authorizedKeys === null || !removeAuthorizedKey(authorizedKeys, id).removed) {
    return {
      ok: false,
      reason: `no enrolled Bridge device marveen-remote:${id} in authorized_keys; pair it first (npm run remote-enroll)`,
    }
  }
  return { ok: true, installId: id, name: chosen }
}
