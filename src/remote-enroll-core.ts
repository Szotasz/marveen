// Pure logic for remote access key enrollment.
//
// This module holds the side-effect-free parts of the enrollment helper so
// they can be unit-tested without touching the real home directory or SSH
// configuration: public-key line validation, restricted authorized_keys line
// construction, replace-by-id merging, host-key parsing, and connection
// bundle building. All filesystem work lives in remote-enroll-fs.ts.

/** Default loopback dashboard port. The enrolled key's permitopen and the
 * connection bundle both target the ACTUAL dashboard port (WEB_PORT); this is
 * only the fallback when a caller does not supply one. A hardcoded value here
 * silently broke any install whose dashboard ran on a non-default port
 * (INSTUX1): the permitopen stayed 3420 while the dashboard moved, so the
 * tunnel hit a dead port. The port is now threaded through from the caller. */
export const REMOTE_PORT = 3420

/** The only key type accepted for enrollment. */
export const ACCEPTED_KEY_TYPE = 'ssh-ed25519'

/**
 * Shape check for the pairing target address (JANKBRIDGE803).
 *
 * A customer typed the email address of his Tailscale ACCOUNT here. Nothing in
 * the chain objected: the bundle was built with it, the Bridge imported it, and
 * the failure surfaced only at connect time as `getaddrinfo EAI_FAIL <email>`.
 * Measured on the shipped Bridge before writing this: parseBundle accepted an
 * email, whitespace, a URL, an embedded newline and a 400-character string --
 * only the empty string was rejected, while the PORT field next to it was fully
 * validated. The asymmetry, not the customer, produced the incident.
 *
 * NOT reusable from the remote-AGENT host check (agent-config.ts
 * REMOTE_HOST_ALLOWED). That one is an ssh DESTINATION charset, where `user@host`
 * is legitimate, so it accepts `someone@gmail.com` -- measured. Reusing it here
 * would look like a fix and would let this exact report through again.
 *
 * Deliberately permissive about hostname purity: `_` is accepted because real
 * machines carry it, and a trailing dot is accepted because an FQDN may be
 * written that way. The job is to reject what CANNOT be a host (an address with
 * `@`, spaces, a URL, control characters), not to enforce RFC 1123.
 */
const HOSTNAME_LABEL = '[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?'
const HOSTNAME_RE = new RegExp(`^${HOSTNAME_LABEL}(?:\\.${HOSTNAME_LABEL})*\\.?$`)

/** Parameters interpolated into a user-facing message. Kept to strings and
 * numbers so the same values can be handed to the dashboard's t() unchanged. */
export type EnrollErrorParams = Record<string, string | number>

export type HostCheck =
  | { ok: true; host: string }
  | { ok: false; reason: string; code: string; params: EnrollErrorParams }

export type DashboardTokenDecision =
  | { include: false }
  | { include: true; token: string }
  | { ok: false; reason: string }

/**
 * Decide what a connection bundle should carry for the dashboard token.
 *
 * The caller asks for a token bundle by DEFAULT; `--no-dashboard-token` opts
 * out. So `includeToken=false` is a deliberate token-free bundle (the device
 * gets the dashboard URL out of band) -- fine.
 *
 * But `includeToken=true` with NO token present is NOT fine: it means the
 * dashboard has not written store/.dashboard-token, which in practice means the
 * dashboard service is not running. A token-free bundle emitted here is unusable
 * -- the device cannot reach the dashboard -- so this FAILS HARD rather than
 * degrading silently. This mirrors the host-key check, which already fails hard
 * for the same "unusable, don't emit it silently" reason; the token is simply
 * the second field that same rule must cover. (INSTNODE806: a broken install
 * whose dashboard never started shipped a token-free bundle on only a warning,
 * and it surfaced downstream as the Bridge's opaque "Nothing to verify".)
 */
export function dashboardTokenDecision(
  includeToken: boolean,
  token: string | null,
): DashboardTokenDecision {
  if (!includeToken) return { include: false }
  if (token === null || token === '') {
    return {
      ok: false,
      reason:
        'no dashboard access token found (store/.dashboard-token is missing, and DASHBOARD_TOKEN is unset). ' +
        'The dashboard service has not written one, which usually means it is not running yet, so a usable ' +
        'bundle cannot be built. Start the service and confirm the dashboard answers on its web port, then ' +
        're-run. To deliberately emit a token-free bundle (the device gets the dashboard URL out of band), ' +
        'pass --no-dashboard-token.',
    }
  }
  return { include: true, token }
}

/**
 * Validate a user-supplied target address. `isIP` covers IPv4 and IPv6
 * literals; anything else must look like a hostname.
 *
 * The email case gets its OWN message on purpose. "Invalid host" would be
 * technically correct and useless: the reporter believed the field wanted his
 * Tailscale identity, so the message has to correct the belief, not the syntax.
 */
export function checkEnrollHost(raw: string, isIP: (s: string) => number): HostCheck {
  const host = raw.trim()
  if (!host) return { ok: false, reason: 'target address is empty', code: 'host_empty', params: {} }
  // Quote back at most 60 characters: enough to recognise what was typed,
  // short enough that a pasted blob does not become the whole message.
  const seen = host.length > 60 ? `${host.slice(0, 60)}...` : host
  if (host.length > 253) {
    return {
      ok: false,
      reason: `target address is too long (${host.length} characters, maximum 253)`,
      code: 'host_too_long',
      params: { length: host.length, max: 253 },
    }
  }
  if (isIP(host) !== 0) return { ok: true, host }
  if (host.includes('@')) {
    return {
      ok: false,
      reason:
        `"${seen}" looks like an email address. The target address is the machine's IP address or ` +
        'hostname; with Tailscale it is the address starting with 100, not the email address of the Tailscale account.',
      code: 'host_email',
      params: { seen },
    }
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(host)) {
    return {
      ok: false,
      reason: `"${seen}" is a URL. Enter only the address, without http:// or a path.`,
      code: 'host_url',
      params: { seen },
    }
  }
  if (!HOSTNAME_RE.test(host)) {
    return {
      ok: false,
      reason: `"${seen}" is not a valid IP address or hostname.`,
      code: 'host_invalid',
      params: { seen },
    }
  }
  return { ok: true, host }
}

/** Prefix that every per-device comment must carry. The full comment is
 * `marveen-remote:<uuid>`, where the uuid is the per-device revocation and
 * replace identifier. */
export const COMMENT_PREFIX = 'marveen-remote:'

/** Bundle format tag, versioned so the consuming side can evolve safely. */
export const BUNDLE_FORMAT = 'marveen-remote/1'

/** Raised for any validation failure so the CLI can print a clear message
 * and exit non-zero without a stack trace. */
export class RemoteEnrollError extends Error {
  /** Stable identifier of this failure, independent of the English wording.
   * The dashboard translates on the code and falls back to `message`, so a
   * code without a translation degrades to English rather than to a blank. */
  readonly code: string
  readonly params: EnrollErrorParams

  constructor(message: string, code: string, params: EnrollErrorParams = {}) {
    super(message)
    this.name = 'RemoteEnrollError'
    this.code = code
    this.params = params
  }
}

export interface ParsedKey {
  keyType: typeof ACCEPTED_KEY_TYPE
  base64: string
  comment: string
  /** The uuid extracted from the comment. */
  installId: string
}

// UUID v4 shape. The connecting device generates this per install; it is the
// stable identity used to revoke or replace a single device's access.
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** True for a marveen-remote install id (UUID v4), the shape validatePublicKeyLine accepts. */
export function isInstallId(value: string): boolean {
  return UUID_V4.test(value)
}

/**
 * Verify a string is canonical standard base64: it decodes and re-encodes to
 * exactly the same text. Buffer.from is lenient (it silently drops invalid
 * characters), so a plain decode is not enough to reject malformed input.
 */
function isCanonicalBase64(s: string): boolean {
  if (s.length === 0 || s.length % 4 !== 0) return false
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return false
  return Buffer.from(s, 'base64').toString('base64') === s
}

/**
 * Parse and validate the OpenSSH wire-format blob for an ed25519 public key.
 * The blob is a sequence of length-prefixed fields:
 *   uint32 len | "ssh-ed25519" | uint32 len | 32-byte public key
 * Anything else (wrong embedded type, wrong key length, trailing bytes) is
 * rejected.
 */
function validateEd25519Blob(base64: string): void {
  if (!isCanonicalBase64(base64)) {
    throw new RemoteEnrollError('key body is not valid base64', 'key_not_base64')
  }
  const buf = Buffer.from(base64, 'base64')
  let off = 0
  if (buf.length < 4) throw new RemoteEnrollError('key blob is too short', 'blob_too_short')
  const typeLen = buf.readUInt32BE(off)
  off += 4
  if (typeLen !== ACCEPTED_KEY_TYPE.length || off + typeLen > buf.length) {
    throw new RemoteEnrollError('key blob has an unexpected type field', 'blob_type_field')
  }
  const embeddedType = buf.subarray(off, off + typeLen).toString('utf8')
  off += typeLen
  if (embeddedType !== ACCEPTED_KEY_TYPE) {
    throw new RemoteEnrollError(
      `embedded key type must be ${ACCEPTED_KEY_TYPE}, found "${embeddedType}"`,
      'blob_type_mismatch',
      { expected: ACCEPTED_KEY_TYPE, found: embeddedType },
    )
  }
  if (off + 4 > buf.length) throw new RemoteEnrollError('key blob is truncated', 'blob_truncated')
  const keyLen = buf.readUInt32BE(off)
  off += 4
  // ed25519 public keys are exactly 32 bytes.
  if (keyLen !== 32) {
    throw new RemoteEnrollError('ed25519 public key must be 32 bytes', 'key_length')
  }
  if (off + keyLen !== buf.length) {
    throw new RemoteEnrollError('key blob has trailing or missing bytes', 'blob_trailing')
  }
}

/**
 * Validate a single OpenSSH public key line of the exact shape
 *   ssh-ed25519 <base64 key> marveen-remote:<uuid>
 * The line must contain nothing else: no authorized_keys options, no extra
 * fields. Returns the parsed pieces or throws RemoteEnrollError.
 */
export function validatePublicKeyLine(rawLine: string): ParsedKey {
  if (typeof rawLine !== 'string') {
    throw new RemoteEnrollError('public key line is required', 'line_required')
  }
  const line = rawLine.trim()
  if (line.length === 0) {
    throw new RemoteEnrollError('public key line is empty', 'line_empty')
  }
  if (line.includes('\n') || line.includes('\r')) {
    throw new RemoteEnrollError('public key line must be a single line', 'line_multiline')
  }
  const fields = line.split(/\s+/)
  if (fields.length !== 3) {
    throw new RemoteEnrollError(
      'line must contain exactly three fields: type, key, comment (no options, no extra fields)',
      'line_fields',
    )
  }
  const [keyType, base64, comment] = fields
  if (keyType !== ACCEPTED_KEY_TYPE) {
    throw new RemoteEnrollError(`key type must be exactly ${ACCEPTED_KEY_TYPE}`, 'key_type', {
      expected: ACCEPTED_KEY_TYPE,
    })
  }
  validateEd25519Blob(base64)
  if (!comment.startsWith(COMMENT_PREFIX)) {
    throw new RemoteEnrollError(`comment must start with "${COMMENT_PREFIX}"`, 'comment_prefix', {
      prefix: COMMENT_PREFIX,
    })
  }
  const installId = comment.slice(COMMENT_PREFIX.length)
  if (!UUID_V4.test(installId)) {
    throw new RemoteEnrollError('comment must be marveen-remote:<uuid v4>', 'comment_uuid')
  }
  return { keyType: ACCEPTED_KEY_TYPE, base64, comment, installId }
}

/** The one listen endpoint the enrolled key may ask for: loopback port 1,
 * which nothing connects to. `port-forwarding` switches remote forwards back
 * on too, and without a permitlisten the key may listen on any loopback port.
 * There is no value that refuses every listen: `none` and port 0 make sshd
 * drop the whole line. Never the dashboard port. */
export const PERMITLISTEN_PORT = 1

/** The oldest sshd that knows permitlisten. Older ones drop a line that
 * carries it, so the enrolled device could not log in at all. */
export const PERMITLISTEN_MIN_SSHD = { major: 7, minor: 8 } as const

/** Should the line carry the listen limit? Yes unless the sshd is known to be
 * older than PERMITLISTEN_MIN_SSHD: an unknown version gets the strict line. */
export function permitListenSupported(version: { major: number; minor: number } | null): boolean {
  if (version === null) return true
  const floor = PERMITLISTEN_MIN_SSHD
  return version.major > floor.major || (version.major === floor.major && version.minor >= floor.minor)
}

function listenLimitOption(listenLimit: boolean): string {
  return listenLimit ? `,permitlisten="127.0.0.1:${PERMITLISTEN_PORT}"` : ''
}

/** Options string prepended to the enrolled key in authorized_keys. This is
 * the tight restriction set: no shell (command forced to /bin/false), no
 * agent/x11/pty, forwarding limited to a single loopback endpoint. */
/** The tight restriction set for a given dashboard port. The permitopen stays
 * a SINGLE loopback endpoint (never a wildcard or a range), and the forced
 * `command="/bin/false"` plus `restrict` are unchanged -- widening any of these
 * would turn the enrolled key into a general port-forward grant on the server.
 * Only the port follows the caller's WEB_PORT. `listenLimit` is false only for
 * an sshd older than PERMITLISTEN_MIN_SSHD. */
export function restrictOptions(webPort: number = REMOTE_PORT, listenLimit = true): string {
  return `restrict,port-forwarding,permitopen="127.0.0.1:${webPort}"${listenLimitOption(listenLimit)},command="/bin/false"`
}

/** The default-port restriction string. Retained for callers/tests that assert
 * the default shape; port-aware callers use restrictOptions(webPort). */
export const RESTRICT_OPTIONS = restrictOptions(REMOTE_PORT)

// ---------------------------------------------------------------------------
// Bridge service-port allowlist (BRIDGEPORT817).
//
// The Bridge can open ADDITIONAL host loopback services on separate tabs; the
// real enforcement is HERE, in the enrolled key's permitopen list -- the
// Bridge-side allowlist is UX, this is the boundary. The policy therefore
// lives server-side (the Bridge REQUESTS, this module VALIDATES):
//   - explicit ports only, NEVER a wildcard or a range;
//   - the dashboard webPort is always included and cannot be removed;
//   - privileged ports (<1024, which covers sshd's canonical 22) are refused
//     outright -- if such a forward is ever legitimately needed, that is a
//     separate owner decision, not an allowlist entry's side effect;
//   - the list is capped, so an allowlist can never quietly approximate "*".
// Every change is written to the config-change ledger by the route layer.
// ---------------------------------------------------------------------------

export const BRIDGE_SERVICE_PORT_MIN = 1024
export const BRIDGE_SERVICE_PORT_MAX = 65535
export const MAX_BRIDGE_SERVICE_PORTS = 12

export type ServicePortListVerdict =
  | { ok: true; ports: number[] }
  | { ok: false; error: string }

/** Validate a requested service-port list. Returns a sorted, deduplicated
 * list (webPort excluded -- it is implicit and always present). */
export function validateBridgeServicePorts(raw: unknown, webPort: number): ServicePortListVerdict {
  if (!Array.isArray(raw)) return { ok: false, error: 'ports must be an array' }
  const out: number[] = []
  for (const item of raw) {
    const port = typeof item === 'number' ? item : NaN
    if (!Number.isInteger(port)) return { ok: false, error: 'every port must be an integer' }
    if (port < BRIDGE_SERVICE_PORT_MIN || port > BRIDGE_SERVICE_PORT_MAX) {
      return { ok: false, error: `port ${port} out of range (${BRIDGE_SERVICE_PORT_MIN}-${BRIDGE_SERVICE_PORT_MAX}; privileged ports are refused)` }
    }
    if (port === webPort) continue // implicit, never refused, never duplicated
    if (!out.includes(port)) out.push(port)
  }
  if (out.length > MAX_BRIDGE_SERVICE_PORTS) {
    return { ok: false, error: `too many ports (max ${MAX_BRIDGE_SERVICE_PORTS})` }
  }
  out.sort((a, b) => a - b)
  return { ok: true, ports: out }
}

/** Restriction options with the webPort plus explicit service ports. The
 * single-port restrictOptions() stays the enrollment default: a fresh device
 * starts with NO service ports. */
export function restrictOptionsWithServices(webPort: number, servicePorts: number[], listenLimit = true): string {
  const permits = [webPort, ...servicePorts.filter((p) => p !== webPort)]
    .map((p) => `permitopen="127.0.0.1:${p}"`)
    .join(',')
  return `restrict,port-forwarding,${permits}${listenLimitOption(listenLimit)},command="/bin/false"`
}

// ---------------------------------------------------------------------------
// Desktop pairing (DESKTOPPAIR1207): the machine dials OUT and exposes its local
// MCP endpoint on this server's loopback with a remote forward (-R). The line
// keeps the Bridge's restrict + forced /bin/false and adds ONE permitlisten.
//
// Measured on OpenSSH 8.2, 8.9, 9.2, 9.6 and 10.0 (Debian/Ubuntu builds, 2026-12-07, 550 cases): permitlisten narrows a
// TCP -R to exactly the named address:port; permitopen narrows -L only, so
// without it -L is wide open -- the dashboard permitopen stays in the line for
// that reason as well as for the uninstaller's self-unpair call. A unix-socket
// -R is NOT caught by any key option: only `AllowStreamLocalForwarding no` in
// sshd_config closes it (docs/desktop-bridge.md). The client must request the
// forward as 127.0.0.1:<port>; "localhost" or no address is refused.
// ---------------------------------------------------------------------------

export function desktopRestrictOptions(webPort: number, listenPort: number): string {
  return `restrict,port-forwarding,permitopen="127.0.0.1:${webPort}",permitlisten="127.0.0.1:${listenPort}",command="/bin/false"`
}

export function buildDesktopRestrictedLine(parsed: ParsedKey, webPort: number, listenPort: number): string {
  return `${desktopRestrictOptions(webPort, listenPort)} ${parsed.keyType} ${parsed.base64} ${parsed.comment}`
}

/** True when an authorized_keys options field is a desktop pairing: it carries a permitlisten other than the Bridge's
 *  own listen limit (`127.0.0.1:PERMITLISTEN_PORT`, BRIDGEPERMITLISTENFIX1207), which every Bridge line now has. */
export function isDesktopOptions(optionsField: string): boolean {
  const bridgeLimit = `127.0.0.1:${PERMITLISTEN_PORT}`
  return [...optionsField.matchAll(/(?:^|,)permitlisten=("[^"]*"|[^,]*)/g)].some((m) => m[1]!.replace(/^"|"$/g, '') !== bridgeLimit)
}

const PERMITOPEN_RE = /permitopen="127\.0\.0\.1:(\d{1,5})"/g

/** The service ports (webPort excluded) currently granted by an options
 * field. Tolerates the single-port legacy shape. */
export function extractServicePorts(optionsField: string, webPort: number): number[] {
  const ports: number[] = []
  for (const m of optionsField.matchAll(PERMITOPEN_RE)) {
    const p = Number(m[1])
    if (p !== webPort && !ports.includes(p)) ports.push(p)
  }
  ports.sort((a, b) => a - b)
  return ports
}

export interface ServicePortsRewrite {
  content: string
  found: boolean
  before: number[]
  after: number[]
}

/**
 * Rewrite the permitopen set of the line carrying marveen-remote:<installId>.
 * Only lines this codebase authored are touched (found by our comment, shape
 * re-verified before rewrite); every other line is preserved byte-for-byte.
 * The key material and comment are reproduced verbatim -- only the options
 * field is rebuilt, from scratch, via restrictOptionsWithServices, so a
 * hand-edited options field cannot smuggle anything through a rewrite.
 */
export function rewriteServicePorts(
  existing: string,
  installId: string,
  webPort: number,
  ports: number[],
  listenLimit = true,
): ServicePortsRewrite {
  const target = `${COMMENT_PREFIX}${installId}`
  const lines = existing.length ? existing.split('\n') : []
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  let found = false
  let before: number[] = []
  const out = lines.map((line) => {
    const fields = keyLineFields(line)
    if (fields.length < 4 || fields[fields.length - 1] !== target) return line
    // Our lines are exactly: <options> ssh-ed25519 <base64> marveen-remote:<uuid>
    // (no spaces inside the options we author). Anything else with our comment
    // is not ours to rewrite.
    if (fields.length !== 4 || fields[1] !== ACCEPTED_KEY_TYPE) return line
    // A desktop line's permitlisten is not a service port: rebuilding the options here would drop it.
    if (isDesktopOptions(fields[0])) return line
    found = true
    before = extractServicePorts(fields[0], webPort)
    return `${restrictOptionsWithServices(webPort, ports, listenLimit)} ${fields[1]} ${fields[2]} ${fields[3]}`
  })
  let content = out.join('\n')
  if (content.length > 0 && !content.endsWith('\n')) content += '\n'
  return { content, found, before, after: found ? [...ports].sort((a, b) => a - b) : [] }
}

/**
 * The fields of an authorized_keys line as sshd sees them: only space and tab
 * separate fields (a trailing CR goes with the line end). JS trim() and \s also
 * take NBSP, VT, FF and other Unicode spaces, so a line sshd rejects could be
 * read as ours and rebuilt into one it accepts.
 */
function keyLineFields(line: string): string[] {
  return line.replace(/^[ \t]+/, '').replace(/[ \t\r]+$/, '').split(/[ \t]+/)
}

export interface ListenLimitUpgrade {
  content: string
  /** Install ids whose line was rewritten. */
  upgraded: string[]
  /** Install ids whose line carries our comment and key type but an options
   * field this code never wrote (edited by hand): left as it is. */
  skipped: string[]
}

/**
 * Add the listen limit to the lines this codebase wrote before it existed. A
 * line is ours when it has exactly four fields, our key type and a
 * `marveen-remote:<uuid>` comment, AND its options field is, byte for byte, one
 * we wrote: the old or the new shape, with the permitopen ports it carries now.
 * Only then is the options field rebuilt, from those same ports in the same
 * order, so the rewrite never adds or drops a port and never changes the
 * dashboard port. A hand-edited options field is not rebuilt: a rebuild would
 * also drop an option added by hand (from=, expiry-time) and widen the line.
 * Every other line is kept byte for byte. Running it twice changes nothing the
 * second time. The caller runs it only on an sshd that knows permitlisten.
 */
export function upgradeListenLimit(existing: string): ListenLimitUpgrade {
  const lines = existing.length ? existing.split('\n') : []
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const upgraded: string[] = []
  const skipped: string[] = []
  const out = lines.map((line) => {
    const fields = keyLineFields(line)
    if (fields.length !== 4 || fields[1] !== ACCEPTED_KEY_TYPE) return line
    if (!fields[3].startsWith(COMMENT_PREFIX) || !isInstallId(fields[3].slice(COMMENT_PREFIX.length))) return line
    const installId = fields[3].slice(COMMENT_PREFIX.length)
    // A desktop pairing's line has its own permitlisten from the start: not a Bridge line to upgrade, nor hand-edited.
    if (isDesktopOptions(fields[0])) return line
    const ports = [...fields[0].matchAll(PERMITOPEN_RE)].map((m) => Number(m[1]))
    const shape = (limit: boolean) => restrictOptionsWithServices(ports[0], ports.slice(1), limit)
    if (ports.length === 0 || (fields[0] !== shape(false) && fields[0] !== shape(true))) {
      skipped.push(installId)
      return line
    }
    if (fields[0] === shape(true)) return line
    upgraded.push(installId)
    return `${shape(true)} ${fields[1]} ${fields[2]} ${fields[3]}`
  })
  if (upgraded.length === 0) return { content: existing, upgraded, skipped }
  let content = out.join('\n')
  if (!content.endsWith('\n')) content += '\n'
  return { content, upgraded, skipped }
}

/**
 * Build the exact restricted authorized_keys line for a validated key.
 * The key material and comment are reproduced verbatim. `webPort` is the actual
 * dashboard port the key may tunnel to (defaults to REMOTE_PORT).
 */
export function buildRestrictedLine(parsed: ParsedKey, webPort: number = REMOTE_PORT, listenLimit = true): string {
  return `${restrictOptions(webPort, listenLimit)} ${parsed.keyType} ${parsed.base64} ${parsed.comment}`
}

/** Extract the trailing comment field of an authorized_keys line, or null if
 * the line is blank. Used to find a prior enrollment by its install id. */
function lineComment(line: string): string | null {
  const trimmed = line.trim()
  if (trimmed.length === 0) return null
  const fields = trimmed.split(/\s+/)
  return fields[fields.length - 1]
}

export type MergeAction = 'added' | 'replaced'

export interface MergeResult {
  content: string
  action: MergeAction
}

/**
 * Merge a restricted line into existing authorized_keys content by install
 * id. If a line already carries the same `marveen-remote:<uuid>` comment it
 * is replaced in place (re-enrollment); every other line is preserved
 * byte-for-byte. Otherwise the restricted line is appended. The result always
 * ends with a single trailing newline.
 */
export function mergeAuthorizedKeys(
  existing: string,
  restrictedLine: string,
  installId: string,
): MergeResult {
  const target = `${COMMENT_PREFIX}${installId}`
  const lines = existing.length ? existing.split('\n') : []
  // A file that ends in a newline yields a trailing '' element; drop it so it
  // does not become a spurious blank line, then re-add exactly one newline.
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }
  let replaced = false
  const out = lines.map((line) => {
    if (lineComment(line) === target) {
      replaced = true
      return restrictedLine
    }
    return line
  })
  if (!replaced) out.push(restrictedLine)
  let content = out.join('\n')
  if (!content.endsWith('\n')) content += '\n'
  return { content, action: replaced ? 'replaced' : 'added' }
}

export interface RemoveResult {
  content: string
  removed: boolean
}

/**
 * Remove the line carrying `marveen-remote:<installId>` from authorized_keys
 * content (the revoke counterpart of mergeAuthorizedKeys). Every other line is
 * preserved byte-for-byte. `removed:false` means no such line existed -- the
 * caller decides whether that is an error or an idempotent no-op. An empty
 * result stays empty (no lone trailing newline is invented).
 */
export function removeAuthorizedKey(existing: string, installId: string): RemoveResult {
  const target = `${COMMENT_PREFIX}${installId}`
  const lines = existing.length ? existing.split('\n') : []
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }
  const out = lines.filter((line) => lineComment(line) !== target)
  const removed = out.length !== lines.length
  let content = out.join('\n')
  if (content.length > 0 && !content.endsWith('\n')) content += '\n'
  return { content, removed }
}

/**
 * Extract the base64 body (second whitespace field) of an OpenSSH ed25519
 * public key file such as /etc/ssh/ssh_host_ed25519_key.pub. The type field
 * must be ssh-ed25519 -- only that key type is pinned -- and the body must be
 * canonical base64. Returns null otherwise.
 */
export function parseHostKeyPub(content: string): string | null {
  const line = content.trim()
  if (line.length === 0) return null
  const fields = line.split(/\s+/)
  if (fields.length < 2) return null
  if (fields[0] !== ACCEPTED_KEY_TYPE) return null
  const body = fields[1]
  if (!isCanonicalBase64(body)) return null
  return body
}

/**
 * Known locations of the sshd ed25519 host public key. The Linux path is the
 * OpenSSH default; macOS keeps /etc under /private (usually symlinked, but the
 * symlink is not guaranteed), and Homebrew / local builds use their own
 * prefixes.
 */
export const HOST_KEY_PUB_CANDIDATES = [
  '/etc/ssh/ssh_host_ed25519_key.pub',
  '/private/etc/ssh/ssh_host_ed25519_key.pub',
  '/opt/homebrew/etc/ssh/ssh_host_ed25519_key.pub',
  '/usr/local/etc/ssh/ssh_host_ed25519_key.pub',
]

/**
 * Extract the ed25519 key body from `ssh-keyscan -t ed25519` output. Keyscan
 * lines are `<host> <type> <base64>`; comment lines start with '#'. Returns
 * null when no valid ed25519 line is present.
 */
export function parseKeyscanEd25519(output: string): string | null {
  for (const raw of output.split('\n')) {
    const line = raw.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const fields = line.split(/\s+/)
    if (fields.length < 3) continue
    if (fields[1] !== ACCEPTED_KEY_TYPE) continue
    if (isCanonicalBase64(fields[2])) return fields[2]
  }
  return null
}

export interface HostKeySources {
  /** Read a file's content, or return null when unreadable/absent. */
  readFile: (path: string) => string | null
  /** Run ssh-keyscan against loopback and return its stdout, or null. */
  keyscan: () => string | null
}

export interface ResolvedHostKey {
  body: string
  /** Where the key came from: a candidate path, or 'ssh-keyscan'. */
  source: string
}

/**
 * Obtain the machine's ed25519 host key body: first from the known public-key
 * file locations, then by asking the running SSH server itself via
 * ssh-keyscan. Returns null only when every source fails, which callers must
 * treat as a hard error -- a connection bundle without a host key is not
 * accepted by the consuming side.
 */
export function resolveHostKey(
  sources: HostKeySources,
  candidates: readonly string[] = HOST_KEY_PUB_CANDIDATES,
): ResolvedHostKey | null {
  for (const path of candidates) {
    const content = sources.readFile(path)
    if (content === null) continue
    const body = parseHostKeyPub(content)
    if (body !== null) return { body, source: path }
  }
  const output = sources.keyscan()
  if (output !== null) {
    const body = parseKeyscanEd25519(output)
    if (body !== null) return { body, source: 'ssh-keyscan' }
  }
  return null
}

export interface ConnectionBundleInput {
  displayName: string
  host: string
  sshPort: number
  sshUser: string
  /** Omitted from the bundle entirely when undefined. */
  hostKey?: string
  installId: string
  /** Dashboard bearer token. Omitted when undefined. A bundle carrying this
   * field is a SECRET: it grants dashboard access to anyone holding it, so it
   * must be transported over a private channel, never email or chat logs. */
  dashboardToken?: string
  /** Actual dashboard port the tunnel targets. Defaults to REMOTE_PORT. Must
   * match the permitopen written by buildRestrictedLine, or the tunnel opens a
   * dead port (INSTUX1). */
  webPort?: number
}

export interface ConnectionBundle {
  format: typeof BUNDLE_FORMAT
  kind: 'connection'
  displayName: string
  host: string
  sshPort: number
  sshUser: string
  remotePort: number
  hostKey?: string
  installId: string
  dashboardToken?: string
}

/**
 * Build the connection bundle object. The hostKey field is optional at the
 * wire level, but the consuming side requires it -- the CLI therefore refuses
 * to emit a bundle without one (see resolveHostKey). Field order matches the
 * documented format: hostKey before installId, dashboardToken last.
 */
export function buildBundle(input: ConnectionBundleInput): ConnectionBundle {
  return {
    format: BUNDLE_FORMAT,
    kind: 'connection',
    displayName: input.displayName,
    host: input.host,
    sshPort: input.sshPort,
    sshUser: input.sshUser,
    remotePort: input.webPort ?? REMOTE_PORT,
    ...(input.hostKey !== undefined ? { hostKey: input.hostKey } : {}),
    installId: input.installId,
    ...(input.dashboardToken !== undefined ? { dashboardToken: input.dashboardToken } : {}),
  }
}

export interface DesktopBundleInput extends ConnectionBundleInput {
  hostKey: string
  webPort: number
  desktopId: string
  listenPort: number
  /** This server's request-signing public key (raw ed25519, base64): the app accepts only requests it signed. */
  serverSignKey: string
  dashboardToken: string
}

/** A desktop bundle: the connection fields plus where the machine must listen and whose requests its MCP takes. A
 *  SECRET (dashboardToken), handed to the machine once. */
export interface DesktopBundle extends Omit<ConnectionBundle, 'kind'> {
  kind: 'desktop'
  hostKey: string
  desktopId: string
  listenPort: number
  serverSignKey: string
  dashboardToken: string
}

export function buildDesktopBundle(input: DesktopBundleInput): DesktopBundle {
  return {
    format: BUNDLE_FORMAT,
    kind: 'desktop',
    displayName: input.displayName,
    host: input.host,
    sshPort: input.sshPort,
    sshUser: input.sshUser,
    remotePort: input.webPort,
    hostKey: input.hostKey,
    installId: input.installId,
    desktopId: input.desktopId,
    listenPort: input.listenPort,
    serverSignKey: input.serverSignKey,
    dashboardToken: input.dashboardToken,
  }
}

/** Encode a bundle as a single-line base64 string. */
export function encodeBundle(bundle: ConnectionBundle | DesktopBundle): string {
  return Buffer.from(JSON.stringify(bundle), 'utf8').toString('base64')
}

/** Decode a base64 bundle back to an object. Exposed for tests and tooling. */
export function decodeBundle(encoded: string): ConnectionBundle {
  return JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as ConnectionBundle
}
