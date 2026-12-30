// Remote access key enrollment helper.
//
// Enrolls a device's SSH public key into the invoking user's authorized_keys
// with a tightly restricted entry, then prints a base64 connection bundle the
// operator can hand back to the device.
//
// Usage:
//   npm run remote-enroll -- "ssh-ed25519 <base64 key> marveen-remote:<uuid>"
//   npm run remote-enroll -- --host 203.0.113.10 --port 2222 "<public key line>"
//   npm run remote-enroll -- --web-port 3421 "<public key line>"
//   npm run remote-enroll -- --no-dashboard-token "<public key line>"
//   npm run remote-enroll -- --device-key [--name "<device name>"] "<public key line>"
//
// --port is the SSH port; --web-port is the dashboard port the enrolled key may
// tunnel to (permitopen) AND the port encoded in the bundle. It defaults to the
// WEB_PORT env / .env value, falling back to REMOTE_PORT. A mismatch between the
// permitopen and the actual dashboard port silently locks the device out
// (INSTUX1): the tunnel opens a dead port and the app reports "dashboard not
// running" forever.
//
// The bundle includes the dashboard bearer token (store/.dashboard-token) by
// default so the connecting app can authenticate against the dashboard. Such a
// bundle is a SECRET: hand it over on a private channel only, never by email.
// Pass --no-dashboard-token to emit a token-free bundle (the device user must
// then obtain the dashboard access URL out of band).
//
// --device-key (BRIDGEINSTKEY1020) carries this device's OWN key instead of the
// shared token: minted for the key line's install id, exactly as the dashboard's
// Bridge pairing does, so the device appears in the device-key list and one
// dashboard revoke cuts both its tunnel and its dashboard access. The remote
// installer asks for it; without the flag the shared-token default is unchanged
// for anyone who scripted this command.

import { readFileSync, realpathSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { hostname, userInfo, networkInterfaces } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isIP } from 'node:net'
import {
  validatePublicKeyLine,
  buildRestrictedLine,
  buildBundle,
  checkEnrollHost,
  encodeBundle,
  resolveHostKey,
  HOST_KEY_PUB_CANDIDATES,
  RemoteEnrollError,
  REMOTE_PORT,
  type ConnectionBundleInput,
} from '../src/remote-enroll-core.js'
import { enrollAuthorizedKey } from '../src/remote-enroll-fs.js'
import { bridgeListenLimit } from '../src/bridge-listen-limit.js'
import { chooseBundleToken, defaultDeviceName, failThenNotify, printThenNotify, withCredential, type BundleTokenChoice, type BundleTokenMode, type PairedDevice } from '../src/bridge-device-key.js'
import { DEVICE_NAME_RE, mintBridgeDeviceKey } from '../src/web/auth-device-keys.js'
import { initDatabase, logConfigChange } from '../src/db.js'
import { resolveSshDir } from '../src/ssh-dir.js'
import { WEB_PORT as ENV_WEB_PORT } from '../src/config.js'

export interface Args {
  keyLine?: string
  host?: string
  port: number
  webPort: number
  tokenMode: BundleTokenMode
  /** Device-key name (--device-key only); defaults to defaultDeviceName(). */
  name?: string
}

/** Dashboard port default: the install's actual WEB_PORT, read from the same
 * .env the service loads (config resolves config-overrides.json > .env), so a
 * manual `remote-enroll` with no --web-port still targets the real port instead
 * of the 3420 default. Explicit --web-port overrides. Falls back to REMOTE_PORT
 * only when .env carries no WEB_PORT (config already applies that default). */
export function defaultWebPort(): number {
  const n = ENV_WEB_PORT
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : REMOTE_PORT
}

export function parseArgs(argv: string[]): Args {
  const out: Args = { port: 22, webPort: defaultWebPort(), tokenMode: 'shared' }
  let noToken = false
  let deviceKey = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--host') {
      const v = argv[++i]
      if (!v) fail('--host requires a value')
      // Same check as the dashboard route: this is the SECOND way a target
      // address enters a bundle, and leaving it open would mean the next
      // person has to find the same bug twice.
      const checked = checkEnrollHost(v, isIP)
      if (!checked.ok) fail(`--host: ${checked.reason}`)
      out.host = v
    } else if (a === '--no-dashboard-token') {
      noToken = true
    } else if (a === '--device-key') {
      deviceKey = true
    } else if (a === '--name') {
      const v = argv[++i]
      if (!v) fail('--name requires a value')
      if (!DEVICE_NAME_RE.test(v.trim())) fail('--name must be 1-64 characters: letters, digits, space, . _ -')
      out.name = v.trim()
    } else if (a === '--port') {
      const v = argv[++i]
      if (!v) fail('--port requires a value')
      const n = Number(v)
      if (!Number.isInteger(n) || n < 1 || n > 65535) fail('--port must be 1..65535')
      out.port = n
    } else if (a === '--web-port') {
      const v = argv[++i]
      if (!v) fail('--web-port requires a value')
      const n = Number(v)
      if (!Number.isInteger(n) || n < 1 || n > 65535) fail('--web-port must be 1..65535')
      out.webPort = n
    } else if (a.startsWith('--')) {
      fail(`unknown flag: ${a}`)
    } else if (out.keyLine === undefined) {
      out.keyLine = a
    } else {
      fail('unexpected extra argument; pass the public key line as a single quoted argument')
    }
  }
  if (noToken && deviceKey) fail('--device-key and --no-dashboard-token are mutually exclusive')
  if (out.name !== undefined && !deviceKey) fail('--name only applies with --device-key')
  out.tokenMode = deviceKey ? 'device' : noToken ? 'none' : 'shared'
  return out
}

function fail(message: string): never {
  process.stderr.write(`error: ${message}\n`)
  process.exit(1)
}

/** Best-effort primary non-loopback IPv4 address of this machine. */
function primaryIPv4(): string | null {
  const ifaces = networkInterfaces()
  for (const name of Object.keys(ifaces)) {
    for (const info of ifaces[name] ?? []) {
      const family = info.family as string | number
      if ((family === 'IPv4' || family === 4) && !info.internal) {
        return info.address
      }
    }
  }
  return null
}

/**
 * Obtain the machine's ed25519 host key: known public-key file locations
 * first, then ssh-keyscan against loopback (covers hosts -- macOS among them
 * -- where the running SSH server's key is not at the conventional path).
 */
function obtainHostKey(): { body: string; source: string } | null {
  return resolveHostKey({
    readFile: (path) => {
      try {
        return readFileSync(path, 'utf8')
      } catch {
        return null
      }
    },
    keyscan: () => {
      try {
        return execFileSync('ssh-keyscan', ['-T', '5', '-t', 'ed25519', '127.0.0.1'], {
          encoding: 'utf8',
          timeout: 15000,
          stdio: ['ignore', 'pipe', 'ignore'],
        })
      } catch {
        return null
      }
    },
  })
}

/**
 * Read the dashboard bearer token the same way the running dashboard resolves
 * it: DASHBOARD_TOKEN env first, then store/.dashboard-token relative to the
 * repo root (this script lives in scripts/). Returns null when neither exists;
 * enrollment still succeeds, the bundle just carries no token.
 */
function readDashboardToken(): string | null {
  const fromEnv = process.env.DASHBOARD_TOKEN?.trim()
  if (fromEnv) return fromEnv
  const scriptDir = dirname(fileURLToPath(import.meta.url))
  const tokenPath = join(scriptDir, '..', 'store', '.dashboard-token')
  try {
    const cached = readFileSync(tokenPath, 'utf8').trim()
    return cached.length > 0 ? cached : null
  } catch {
    return null
  }
}

/**
 * The bundle's dashboard credential for this run (see chooseBundleToken).
 * `openDb` exists for the tests: they open an in-memory database first and pass
 * a no-op, so the device-key path is exercised end to end without ever opening
 * the install's real store/claudeclaw.db.
 */
export function bundleCredential(
  args: Pick<Args, 'tokenMode' | 'name'>,
  installId: string,
  action: string,
  openDb: () => void = () => initDatabase(),
): BundleTokenChoice {
  const deviceName = args.name ?? defaultDeviceName(installId)
  return chooseBundleToken(args.tokenMode, {
    readSharedToken: readDashboardToken,
    mintDeviceKey: () => {
      openDb()
      const minted = mintBridgeDeviceKey(deviceName, installId)
      logConfigChange('security.bridge_enroll', null, `${deviceName} (${installId}) ${action} device_key_cli`, 'cli')
      return minted
    },
  })
}

export interface EnrollDeps {
  /** .ssh directory the restricted line is written into. */
  sshDir: string
  /** This machine's ed25519 host key, or null when none can be found. */
  obtainHostKey: () => { body: string; source: string } | null
  /** Opens the install database for --device-key (tests pass a no-op after ':memory:'). */
  openDb?: () => void
  /** Diagnostics sink (stderr in the CLI). */
  note?: (line: string) => void
  /** What `sshd -V` printed, for the listen-limit decision; the real sshd when left out. */
  sshdVersionText?: () => Promise<string | null>
}

/** A failure carries the device when its authorized_keys line was already written: it has access, so the owner is told. */
export type EnrollOutcome =
  | { ok: true; encoded: string; device: PairedDevice }
  | { ok: false; reason: string; device?: Pick<PairedDevice, 'installId' | 'name'> }

/**
 * One enrollment, end to end except argv and stdout: write the restricted
 * authorized_keys line, resolve the host key, pick the credential and build the
 * encoded bundle. Exported so the tests run the REAL chain -- including the step
 * that puts the chosen credential into the bundle, which a review mutant
 * (`readDashboardToken() ?? choice.token`) showed was otherwise unpinned.
 */
export async function runEnroll(args: Args, deps: EnrollDeps): Promise<EnrollOutcome> {
  const note = deps.note ?? (() => {})
  if (args.keyLine === undefined) {
    return { ok: false, reason: 'missing public key line. Usage: npm run remote-enroll -- "<public key line>"' }
  }

  let parsed
  try {
    parsed = validatePublicKeyLine(args.keyLine)
  } catch (err) {
    if (err instanceof RemoteEnrollError) return { ok: false, reason: err.message }
    throw err
  }

  const listen = await bridgeListenLimit(deps.sshdVersionText)
  if (listen.warning !== null) note(`warning: ${listen.warning}`)
  const restrictedLine = buildRestrictedLine(parsed, args.webPort, listen.listenLimit)
  const result = await enrollAuthorizedKey({
    sshDir: deps.sshDir,
    restrictedLine,
    installId: parsed.installId,
  })

  // From here on the device has access, so every failure names it: the owner is told whatever comes next.
  const device = { installId: parsed.installId, name: args.name ?? defaultDeviceName(parsed.installId) }
  try {
    const rest = await finishEnroll(args, deps, note, parsed.installId, result)
    return rest.ok ? { ok: true, encoded: rest.encoded, device: { ...device, again: result.action === 'replaced', ownKey: rest.ownKey } } : { ...rest, device }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err), device }
  }
}

/** The part of runEnroll after the authorized_keys line is written: host key, credential, bundle. */
async function finishEnroll(
  args: Args,
  deps: EnrollDeps,
  note: (line: string) => void,
  installId: string,
  result: Awaited<ReturnType<typeof enrollAuthorizedKey>>,
): Promise<{ ok: true; encoded: string; ownKey: boolean } | { ok: false; reason: string }> {
  for (const w of result.warnings) {
    note(`warning: ${w}`)
  }
  note(
    `${result.action === 'replaced' ? 'Replaced' : 'Added'} restricted entry for marveen-remote:${installId} in ${result.authorizedKeysPath}`,
  )

  // Assemble the connection bundle. The consuming side requires the host key,
  // so a bundle without one would be unusable -- fail hard instead of emitting
  // it silently. (The enrolled authorized_keys entry above is harmless on its
  // own and stays; re-running after fixing the SSH server replaces it by id.)
  const explicitHost = args.host
  const host = explicitHost ?? primaryIPv4() ?? hostname()
  const resolved = deps.obtainHostKey()
  if (resolved === null) {
    return {
      ok: false,
      reason:
        'could not obtain this machine\'s ssh-ed25519 host key ' +
        `(checked ${HOST_KEY_PUB_CANDIDATES.join(', ')} and ssh-keyscan on 127.0.0.1). ` +
        'Ensure the SSH server is running (on macOS: System Settings > General > Sharing > Remote Login), then re-run.',
    }
  }
  note(`host key: ${resolved.source}`)
  if (!explicitHost) {
    note(`hint: host resolved to "${host}". Verify this is the address the device will reach; override with --host if needed.`)
  }

  const bundleInput: ConnectionBundleInput = {
    displayName: hostname(),
    host,
    sshPort: args.port,
    sshUser: userInfo().username,
    installId,
    hostKey: resolved.body,
    webPort: args.webPort,
  }

  // Token-bundle decision (INSTNODE806): a token was requested by default, so a
  // MISSING token is a hard failure (the dashboard has not written one -- it is
  // not running), not a silent degrade to an unusable token-free bundle. This is
  // the same "unusable -- fail hard instead of emitting it silently" rule the
  // host-key check above already applies. `--no-dashboard-token` still emits a
  // deliberate token-free bundle. `--device-key` mints this device's own key and
  // never reads the shared token (BRIDGEINSTKEY1020). It opens the database
  // directly, like dashboard-user does, so it works before the dashboard's
  // first start too; the running dashboard picks the new row up on first use.
  const choice = bundleCredential(args, installId, result.action, deps.openDb)
  if (!choice.ok) return { ok: false, reason: choice.reason }
  if (choice.source === 'device') {
    note(
      `device key ${choice.replaced ? 'replaced' : 'minted'} for marveen-remote:${installId}; ` +
        'it is listed and revocable under the dashboard device keys. The bundle carries it: treat the bundle as a secret.',
    )
  } else if (choice.source === 'shared') {
    note(
      'NOTE: this bundle contains the dashboard access token. Treat it as a secret: ' +
        'hand it over on a private channel, never by email or shared chat. ' +
        'Use --no-dashboard-token to emit a token-free bundle.',
    )
  }

  return {
    ok: true,
    encoded: encodeBundle(buildBundle(withCredential(bundleInput, choice))),
    ownKey: choice.source === 'device',
  }
}

/** Prints what came of the enrollment and tells the owner about the device; gives the exit code. */
export async function reportEnroll(outcome: EnrollOutcome, deps: Parameters<typeof failThenNotify>[2]): Promise<number> {
  if (!outcome.ok) {
    await failThenNotify(outcome.reason, outcome.device, deps)
    return 1
  }
  // The owner is told about the device on their channel, as after a dashboard pairing.
  await printThenNotify(
    `----- BEGIN CONNECTION BUNDLE -----\n${outcome.encoded}\n----- END CONNECTION BUNDLE -----\n`,
    outcome.device,
    deps,
  )
  return 0
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2))
  // ENROLL813: this CLI used to hardcode homedir()/.ssh and did not know the
  // MARVEEN_SSH_DIR seam at all (grep -c MARVEEN_SSH_DIR on this file was 0).
  // Nothing automated calls it today -- but any future automated caller would
  // have written the operator's real authorized_keys with no way to redirect it,
  // which is the same shape as the leak this change closes. One resolver for
  // every writer, or the next copy drifts again.
  const sshDir = resolveSshDir((dir) => {
    process.stderr.write(`warning: MARVEEN_SSH_DIR override active -- writing to ${dir}, not the real ~/.ssh\n`)
  })
  const outcome = await runEnroll(args, {
    sshDir,
    obtainHostKey,
    note: (line) => process.stderr.write(`${line}\n`),
  })
  return reportEnroll(outcome, {
    write: (text) => process.stdout.write(text),
    writeErr: (text) => process.stderr.write(text),
  })
}

// Import-guard (channel-coordinator idiom): run the CLI only when this file
// IS the invoked script. The INSTUX1 regression test imports defaultWebPort
// above, and an unguarded main() would execute the whole enrollment
// (host-key scan, authorized_keys write) at import time.
//
// Realpath on BOTH sides (Marveen review, msg 23506, measured): a bare URL
// comparison silently no-ops when the script is invoked through a SYMLINKED
// ABSOLUTE path -- exit 0, zero output, and the installer reads that as
// "no bundle", which is exactly the silent-failure family this card exists
// for. On a realpath failure fall back to the URL comparison rather than
// going silent: an exotic fs must degrade to the old behaviour, not to a
// CLI that never runs.
function isInvokedDirectly(): boolean {
  const argv1 = process.argv[1]
  if (!argv1) return false
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return import.meta.url === pathToFileURL(argv1).href
  }
}

if (isInvokedDirectly()) {
  main()
    // A connection the notice left open must not hold the command; stdout is flushed first.
    .then((code) => process.stdout.write('', () => process.exit(code)))
    .catch((err) => {
      process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exit(1)
    })
}
