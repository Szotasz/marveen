#!/usr/bin/env node
import { randomBytes } from 'node:crypto'
import { lstat, open, readFile, realpath, rename, stat, unlink } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PREFIX = 'graph-office-convert: '
const EXTENSIONS = new Set('doc docx dot dotx dotm xls xlsx xlsm ppt pptx pps ppsx rtf odt ods odp'.split(' '))
const REDIRECTS = new Set([301, 302, 303, 307, 308])
const CONFIG = ['GRAPH_TENANT_ID', 'GRAPH_CLIENT_ID', 'GRAPH_CLIENT_SECRET_FILE']
const HELP = `Usage: node scripts/graph-office-convert.mjs --drive-id ID (--item-id ID | --path PATH) --out FILE
Read an existing Office item and write a local PDF. No remote upload or deletion.
Path extensions: ${[...EXTENSIONS].join(', ')} (case insensitive).
Required environment: ${CONFIG.join(', ')}.
The secret file contains the raw client secret, not KEY=value syntax.
Exit codes: 0 PDF written/help; 2 usage/config/local preflight; 3 token failure;
4 conversion/download/output failure. The documented 2 MB limit is not enforced locally.
`

function argsOf(argv) {
  const flags = new Map()
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]
    const value = argv[i + 1]
    if (!['--drive-id', '--item-id', '--path', '--out'].includes(key) || flags.has(key) ||
        typeof value !== 'string' || !value.trim() || value.startsWith('-')) throw new Error('invalid arguments')
    flags.set(key, value)
  }
  if (!flags.has('--drive-id') || !flags.has('--out') || flags.has('--item-id') === flags.has('--path')) {
    throw new Error('invalid arguments')
  }
  return flags
}

function idSegment(value) {
  const s = value.trim()
  if (!s || s === '.' || s === '..' || /[\x00-\x1f\x7f]/u.test(s)) throw new Error('invalid identifier')
  return encodeURIComponent(s)
}

function contentUrl(flags) {
  const drive = idSegment(flags.get('--drive-id'))
  let target
  if (flags.has('--item-id')) {
    target = `items/${idSegment(flags.get('--item-id'))}`
  } else {
    const raw = flags.get('--path').trim().replace(/^\//u, '')
    const parts = raw.split('/')
    if (/[\\\x00-\x1f\x7f]/u.test(raw) || parts.some(p => !p.trim() || ['.', '..'].includes(p.trim()))) {
      throw new Error('invalid drive-relative path')
    }
    const extension = parts.at(-1).split('.').at(-1).toLowerCase()
    if (!EXTENSIONS.has(extension) || !parts.at(-1).includes('.')) throw new Error('unsupported path format')
    target = `root:/${parts.map(p => encodeURIComponent(p)).join('/')}:`
  }
  return `https://graph.microsoft.com/v1.0/drives/${drive}/${target}/content?format=pdf`
}

function downloadUrl(location) {
  if (!location || !location.trim()) throw new Error('invalid download redirect')
  const url = new URL(location)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('invalid download redirect')
  return url.href
}

function httpError(stage, status) {
  if (status === 403) return 'access denied (HTTP 403); check application permissions and site grant'
  if (status === 404) return 'item not found (HTTP 404)'
  if (status === 406 || status === 415) return `requested conversion format is unsupported (HTTP ${status})`
  if (status === 400) return 'conversion request rejected (HTTP 400); source format may be unsupported'
  return `${stage} failed HTTP ${status}`
}

async function request(url, init) {
  return globalThis.fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(60_000) })
}

/** All diagnostics are fixed text/statuses: API errors and signed URLs may contain credentials. */
export async function main(argv = process.argv.slice(2), { env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) {
    stdout.write(HELP)
    return 0
  }
  let stage = 'preflight'
  let status = 'unavailable'
  let temp
  let created = false
  const fail = (code, message) => { stderr.write(PREFIX + message + '\n'); return code }
  try {
    let flags, url
    try {
      flags = argsOf(argv)
      url = contentUrl(flags)
    } catch (error) {
      // These messages are chosen above; input values are never interpolated.
      return fail(2, error.message)
    }
    const config = {}
    for (const key of CONFIG) {
      const value = typeof env[key] === 'string' ? env[key].trim() : ''
      if (!value) return fail(2, `missing ${key}`)
      config[key] = value
    }
    const tenant = config.GRAPH_TENANT_ID
    if (['.', '..'].includes(tenant) || /[\/\\\x00-\x1f\x7f]/u.test(tenant)) return fail(2, 'invalid GRAPH_TENANT_ID')
    let secret
    try {
      secret = (await readFile(config.GRAPH_CLIENT_SECRET_FILE, 'utf8')).trim()
      if (!secret) throw new Error()
    } catch {
      return fail(2, 'invalid GRAPH_CLIENT_SECRET_FILE')
    }
    const output = resolve(flags.get('--out'))
    try {
      if (!(await stat(dirname(output))).isDirectory()) throw new Error()
      let existing
      try { existing = await lstat(output) } catch (error) { if (error.code !== 'ENOENT') throw error }
      if (existing && !existing.isFile()) throw new Error()
      const secretIdentity = await stat(config.GRAPH_CLIENT_SECRET_FILE)
      // File identity also protects aliases whose spelling differs on a case-insensitive filesystem.
      if (existing && existing.dev === secretIdentity.dev && existing.ino === secretIdentity.ino) throw new Error()
      const secretPath = await realpath(config.GRAPH_CLIENT_SECRET_FILE)
      // Resolve the parent too, so a symlinked directory cannot alias the secret path.
      const canonicalOutput = resolve(await realpath(dirname(output)), basename(output))
      if (canonicalOutput === secretPath || output === resolve(config.GRAPH_CLIENT_SECRET_FILE)) throw new Error()
    } catch {
      return fail(2, 'invalid local output')
    }

    stage = 'token'
    const tokenResponse = await request(`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: config.GRAPH_CLIENT_ID, client_secret: secret,
        grant_type: 'client_credentials', scope: 'https://graph.microsoft.com/.default' }),
    })
    status = tokenResponse.status
    if (!tokenResponse.ok) return fail(3, `token failed HTTP ${status}`)
    const token = (await tokenResponse.json())?.access_token
    if (typeof token !== 'string' || !token.trim()) return fail(3, `token failed HTTP ${status}`)

    stage = 'convert'
    status = 'unavailable'
    let response = await request(url, { method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/pdf' } })
    status = response.status
    if (status !== 200 && status !== 302) return fail(4, httpError(stage, status))
    let hops = 0
    while (REDIRECTS.has(response.status)) {
      if (++hops > 5) return fail(4, 'download redirect limit exceeded')
      let location
      try { location = downloadUrl(response.headers.get('location')) } catch { return fail(4, 'invalid download redirect') }
      stage = 'download'
      status = 'unavailable'
      // Preauthenticated download URLs must never receive the Graph bearer or cookies.
      response = await request(location, { method: 'GET', credentials: 'omit' })
      status = response.status
    }
    if (status !== 200) return fail(4, httpError(stage, status))
    const bytes = Buffer.from(await response.arrayBuffer())
    if (bytes.subarray(0, 1024).indexOf('%PDF-') < 0) return fail(4, 'response is not a PDF')
    stage = 'output'
    temp = resolve(dirname(output), `.graph-office-convert-${randomBytes(12).toString('hex')}.tmp`)
    const handle = await open(temp, 'wx', 0o600)
    created = true
    try { await handle.writeFile(bytes) } finally { await handle.close() }
    await rename(temp, output)
    created = false
    stdout.write(PREFIX + 'PDF written\n')
    return 0
  } catch {
    if (stage === 'preflight') return fail(2, 'local preflight failed')
    if (stage === 'output') return fail(4, 'output failed')
    return fail(stage === 'token' ? 3 : 4, `${stage} failed HTTP ${status}`)
  } finally {
    if (created) {
      try { await unlink(temp) } catch { /* Only this invocation's temporary file is eligible. */ }
    }
  }
}

try {
  if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
    process.exitCode = await main()
  }
} catch { /* Import-safe when the caller's argv does not identify a file. */ }
