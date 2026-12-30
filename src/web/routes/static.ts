import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, statSync, type Stats } from 'node:fs'
import type http from 'node:http'
import { join, basename } from 'node:path'
import { serveFile, etagMatches, MIME } from '../http-helpers.js'
import { serveContainedFile } from '../safe-file.js'
import { logger } from '../../logger.js'
import { PROJECT_ROOT, BRAND_NAME, STORE_DIR, DASHBOARD_CUSTOM_THEME } from '../../config.js'
import type { RouteContext } from './types.js'

// Substitute the configured brand into the PWA manifest's user-visible fields
// (name/short_name) so an install that sets BRAND_NAME shows its own name on
// the installed home-screen icon. Replaces only those two quoted string values
// in place, preserving the file's exact formatting (whitespace + trailing
// newline), so a stock install (brandName == the shipped default) serves the
// file BYTE-FOR-BYTE unchanged. Keyed on the exact `"name"` / `"short_name"`
// keys (the `"name"` rule cannot match `"short_name"`). Pure + side-effect-free
// so it is provable independent of the request pipeline; a manifest missing the
// keys is returned untouched rather than throwing.
export function buildManifest(raw: string, brandName: string): string {
  return raw
    .replace(/^(\s*"name"\s*:\s*)"[^"]*"/m, (_m, p: string) => `${p}${JSON.stringify(`${brandName} Dashboard`)}`)
    .replace(/^(\s*"short_name"\s*:\s*)"[^"]*"/m, (_m, p: string) => `${p}${JSON.stringify(brandName)}`)
}

// Returns a short version token derived from a web asset's mtime+size so the
// asset URL changes whenever the file changes, busting browser cache.
function assetVersion(webDir: string, fileName: string): string {
  try {
    const s = statSync(join(webDir, fileName))
    return `${s.mtimeMs.toString(36)}-${s.size.toString(36)}`
  } catch {
    return '0'
  }
}

// Optional install-local dashboard theme (GH #2868). The owner drops a CSS file
// at store/custom-theme.css; the dashboard then links it after style.css and the
// theme toggle gains a third state (data-theme="custom", see web/app.js).
//
// Security shape: the file is read from ONE fixed path (STORE_DIR + a constant
// name), never from anything in the request, so there is no path parameter to
// traverse. The route is public (the login screen is themed too), so the file
// must not be a way to point it at another file:
//   - it is opened ONCE with O_NOFOLLOW (a symlink at the path fails the open),
//     non-blocking (a FIFO cannot hang the request);
//   - the checks run on that descriptor (fstat), not on the path: a regular
//     file, nlink === 1 (a hard link to a secret is a regular file to lstat,
//     security review on #3283), 1..MAX bytes;
//   - the body is read from the same descriptor, and after the read the path must
//     still name that inode (a second layer);
//   - the body itself must start with CUSTOM_THEME_MARKER. This is the deciding check:
//     it runs on the very bytes that are sent, whatever the path named at any moment.
// index.html links the theme only when the same checks pass. It is served with
// the .css MIME type only. Its CONTENT is not sanitised: it is the owner's own
// file in the install's private store/ (see docs/en/custom-theme.md for what a
// stylesheet can do without a CSP).
export const CUSTOM_THEME_FILE = 'custom-theme.css'
export const CUSTOM_THEME_MAX_BYTES = 256 * 1024
// The exact first bytes of a theme file: no BOM, no space before it.
export const CUSTOM_THEME_MARKER = '/* marveen-custom-theme */'
const THEME_MARKER_BYTES = Buffer.from(CUSTOM_THEME_MARKER)
let markerWarned = false

interface CustomTheme { stat: Stats; body: Buffer }

// O_NOFOLLOW / O_NONBLOCK are POSIX; on a platform without them the lstat
// pre-check below still refuses a symlink, and fstat still refuses the rest.
const THEME_OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)

// CUSTOMTHEMERACE1204: off unless the install turns it on (DASHBOARD_CUSTOM_THEME=1 in .env);
// off, nothing is opened, the route answers 404 and index.html does not link it.
function openCustomTheme(storeDir: string): CustomTheme | null {
  if (!DASHBOARD_CUSTOM_THEME) return null
  const file = join(storeDir, CUSTOM_THEME_FILE)
  let fd: number | undefined
  try {
    if (!lstatSync(file).isFile()) return null
    fd = openSync(file, THEME_OPEN_FLAGS)
    const st = fstatSync(fd)
    if (!st.isFile() || st.nlink !== 1 || st.size < 1 || st.size > CUSTOM_THEME_MAX_BYTES) return null
    const buf = Buffer.alloc(st.size)
    let off = 0
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off)
      if (n === 0) break
      off += n
    }
    const body = buf.subarray(0, off)
    // nlink belongs to the inode, not to the moment of the open: a file opened while
    // it had a second name (a hard link swapped in by rename) can drop back to
    // nlink === 1 before the fstat above. So the descriptor and the path are checked
    // once more: a second layer, the marker below decides.
    const after = fstatSync(fd)
    const now = lstatSync(file)
    if (after.nlink !== 1 || now.ino !== st.ino || now.dev !== st.dev) return null
    // The deciding check, on the bytes that will be sent; never on a second read.
    if (!body.subarray(0, THEME_MARKER_BYTES.length).equals(THEME_MARKER_BYTES)) {
      if (!markerWarned) {
        markerWarned = true
        logger.warn({ path: file, reason: 'no-marker' },
          `the custom theme is ignored: the file must start with ${CUSTOM_THEME_MARKER} at its very first byte (no BOM, no space before it)`)
      }
      return null
    }
    return { stat: st, body }
  } catch {
    return null
  } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* already closed */ } }
  }
}

// The theme's own sender (serveFile takes a path, which would be a second,
// unchecked lookup). Same ETag shape and Cache-Control as serveFile gives a
// versioned asset; no gzip (the file is at most 256 KiB and loaded once per
// ?v= version).
function sendCustomTheme(req: http.IncomingMessage, res: http.ServerResponse, theme: CustomTheme): void {
  const etag = `"${theme.stat.mtimeMs}-${theme.stat.size}"`
  const headers = {
    ETag: etag,
    'Last-Modified': theme.stat.mtime.toUTCString(),
    'Cache-Control': 'private, max-age=86400',
  }
  if (etagMatches(req.headers['if-none-match'], etag)) {
    res.writeHead(304, headers)
    res.end()
    return
  }
  res.writeHead(200, { ...headers, 'Content-Type': MIME['.css'], 'X-Content-Type-Options': 'nosniff' })
  res.end(theme.body)
}

function customThemeVersion(s: Stats): string {
  return `${s.mtimeMs.toString(36)}-${s.size.toString(36)}`
}

function serveIndexHtml(ctx: RouteContext, webDir: string, storeDir: string): void {
  const { req, res } = ctx
  try {
    const filePath = join(webDir, 'index.html')
    const s = statSync(filePath)
    // Both versioned asset tokens are part of the index ETag: a cached
    // index.html must be invalidated whenever the rewritten ?v= URLs change.
    // An install without a custom theme keeps exactly the four-part ETag it had
    // before the hook; with one, its version is appended so editing the theme
    // file invalidates a cached index.html (whose link carries the new ?v=).
    const theme = openCustomTheme(storeDir)?.stat ?? null
    const themeTag = theme ? `-${customThemeVersion(theme)}` : ''
    const etag = `"${s.mtimeMs}-${s.size}-${assetVersion(webDir, 'app.js')}-${assetVersion(webDir, 'style.css')}${themeTag}"`
    const ifNoneMatch = req.headers['if-none-match']
    if (ifNoneMatch === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' })
      res.end()
      return
    }
    let html = readFileSync(filePath, 'utf-8')
      .replace(
        /(<script\s+src=")\/app\.js(")/,
        `$1/app.js?v=${assetVersion(webDir, 'app.js')}$2`,
      )
      // style.css gets the same ?v= cache-busting as app.js so both can be
      // served with a long max-age (see tryHandleStatic below).
      .replace(
        /(<link\s+rel="stylesheet"\s+href=")\/style\.css(")/,
        `$1/style.css?v=${assetVersion(webDir, 'style.css')}$2`,
      )
      // Bake the iOS home-screen label into apple-mobile-web-app-title so an
      // installed PWA shows the configured main-agent name (BRAND_NAME), not the
      // bundled "Marveen" default. Done server-side (not JS) so it is reliable
      // at "Add to Home Screen" time regardless of script timing.
      .replace(
        /(<meta name="apple-mobile-web-app-title" content=")[^"]*(">)/,
        `$1${escapeAttr(BRAND_NAME)}$2`,
      )
    if (theme) {
      // Inserted right after the style.css link so its [data-theme="custom"]
      // block wins over :root at equal specificity. The id lets app.js see that
      // the theme exists without a request of its own.
      html = html.replace(
        /(<link\s+rel="stylesheet"\s+href="\/style\.css[^"]*">)/,
        `$1\n  <link rel="stylesheet" id="customThemeCss" href="/custom-theme.css?v=${customThemeVersion(theme)}">`,
      )
    }
    res.writeHead(200, {
      'Content-Type': MIME['.html'],
      ETag: etag,
      'Cache-Control': 'no-cache',
    })
    res.end(html)
  } catch {
    res.writeHead(404); res.end('Not found')
  }
}

// Resolve the stored main-agent avatar's MIME type (null if none stored, so we
// keep the static fallback icons). Mirrors the /api/marveen/avatar route's
// extension probe order.
function detectAvatarType(): string | null {
  for (const ext of ['.png', '.jpg', '.jpeg', '.webp']) {
    if (existsSync(join(PROJECT_ROOT, 'store', `marveen-avatar${ext}`))) return MIME[ext]
  }
  return null
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// Allowlist for the /avatars/ and /icons/ single-segment filename (mirrors the
// NAME_RE + basename() guard in routes/docs.ts). Combined with the basename()
// check below this blocks path traversal (../, absolute paths, nested
// segments). AVATARSROUTE1203: image names only (web/avatars and web/icons ship png only; the unreferenced
// gallery.html is gone, and an HTML or SVG page there ran on the owner's origin); the content itself is checked by
// serveContainedFile. Defense-in-depth, the pathname is already WHATWG-normalized upstream.
const STATIC_NAME_RE = /^[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp)$/

// The libraries index.html loads (web/vendor/README.md). Only these names are served; the version is in the name, so a
// new version is a new URL and the long max-age is safe.
export const VENDOR_FILES: ReadonlyMap<string, 'js' | 'css'> = new Map([
  ['xterm-5.5.0.css', 'css'],
  ['xterm-5.5.0.js', 'js'],
  ['addon-fit-0.10.0.js', 'js'],
  ['qrcode-generator-2.0.4.js', 'js'],
])

export async function tryHandleStatic(ctx: RouteContext, webDir: string, storeDir: string = STORE_DIR): Promise<boolean> {
  const { req, res, path } = ctx

  if (path === '/' || path === '/index.html') { serveIndexHtml(ctx, webDir, storeDir); return true }
  // app.js/style.css URLs are versioned (?v=mtime-size, rewritten into
  // index.html above), so a long max-age is safe: any content change produces
  // a new URL. index.html itself stays no-cache.
  if (path === '/style.css') { serveFile(req, res, join(webDir, 'style.css'), { cacheSeconds: 86400 }); return true }
  if (path === '/custom-theme.css') {
    // Exact path only; the URL's ?v= is not part of `path`. Versioned like
    // style.css, so the same long max-age is safe.
    const theme = openCustomTheme(storeDir)
    if (theme) sendCustomTheme(req, res, theme)
    else { res.writeHead(404); res.end() }
    return true
  }
  if (path === '/app.js') { serveFile(req, res, join(webDir, 'app.js'), { cacheSeconds: 86400 }); return true }
  if (path === '/manifest.json') {
    // Brand the manifest (name/short_name -> BRAND_NAME, byte-preserving for the
    // shipped default via buildManifest) and, when a main-agent avatar is stored,
    // repoint the install icons at the live avatar so the home-screen / PWA icon
    // matches the browser favicon (<link rel="icon" href="/api/marveen/avatar">).
    // The declared icon MIME type is detected from the stored file -- Chrome drops
    // icons whose type lies. Falls back to the static manifest if anything fails.
    try {
      const branded = buildManifest(readFileSync(join(webDir, 'manifest.json'), 'utf-8'), BRAND_NAME)
      const avatarType = detectAvatarType()
      if (!avatarType) {
        res.writeHead(200, { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'no-cache' })
        res.end(branded)
      } else {
        const manifest = JSON.parse(branded)
        manifest.icons = [
          { src: '/api/marveen/avatar', sizes: '192x192', type: avatarType, purpose: 'any' },
          { src: '/api/marveen/avatar', sizes: '512x512', type: avatarType, purpose: 'any' },
        ]
        res.writeHead(200, { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'no-cache' })
        res.end(JSON.stringify(manifest))
      }
    } catch {
      serveFile(req, res, join(webDir, 'manifest.json'))
    }
    return true
  }
  if (path === '/sw.js') { serveFile(req, res, join(webDir, 'sw.js')); return true }

  if (path.startsWith('/lang/')) {
    const langFile = path.replace('/lang/', '')
    // Allowlist: only the two known language files (no path traversal).
    if (langFile === 'hu.js' || langFile === 'en.js') {
      // AVATARSROUTE1203: not followed elsewhere (a symlinked hu.js would run its target in the owner's page)
      serveContainedFile(req, res, join(webDir, 'lang'), join(webDir, 'lang', langFile), 'js')
      return true
    }
    res.writeHead(404); res.end()
    return true
  }

  if (path.startsWith('/vendor/')) {
    const vendorFile = path.slice('/vendor/'.length)
    const kind = VENDOR_FILES.get(vendorFile)
    if (!kind) { res.writeHead(404); res.end(); return true }
    serveContainedFile(req, res, join(webDir, 'vendor'), join(webDir, 'vendor', vendorFile), kind, { cacheSeconds: 86400 })
    return true
  }

  if (path.startsWith('/avatars/')) {
    const avatarFile = path.replace('/avatars/', '')
    if (!STATIC_NAME_RE.test(avatarFile) || basename(avatarFile) !== avatarFile) {
      res.writeHead(404); res.end()
      return true
    }
    // AVATARSROUTE1203: a real image file under web/avatars, or the same bare 404 a missing one gets
    serveContainedFile(req, res, join(webDir, 'avatars'), join(webDir, 'avatars', avatarFile), 'image', { cacheSeconds: 3600 })
    return true
  }

  if (path.startsWith('/icons/')) {
    const iconFile = path.replace('/icons/', '')
    if (!STATIC_NAME_RE.test(iconFile) || basename(iconFile) !== iconFile) {
      res.writeHead(404); res.end()
      return true
    }
    serveContainedFile(req, res, join(webDir, 'icons'), join(webDir, 'icons', iconFile), 'image', { cacheSeconds: 3600 })
    return true
  }

  return false
}
