import { existsSync, lstatSync, readFileSync, statSync, type Stats } from 'node:fs'
import { join, basename } from 'node:path'
import { serveFile, MIME } from '../http-helpers.js'
import { serveContainedFile } from '../safe-file.js'
import { PROJECT_ROOT, BRAND_NAME, STORE_DIR } from '../../config.js'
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
// traverse. It counts only as a regular file (lstat: a symlink at the path is
// ignored, so the route cannot be pointed at another file) of 1..MAX bytes, and
// it is served with the .css MIME type only. Its CONTENT is not sanitised: it is
// the owner's own file in the install's private store/, the same trust level as
// web/style.css, which the owner can edit anyway. See docs/en/custom-theme.md.
export const CUSTOM_THEME_FILE = 'custom-theme.css'
export const CUSTOM_THEME_MAX_BYTES = 256 * 1024

function customThemeStat(storeDir: string): Stats | null {
  try {
    const s = lstatSync(join(storeDir, CUSTOM_THEME_FILE))
    if (!s.isFile() || s.size === 0 || s.size > CUSTOM_THEME_MAX_BYTES) return null
    return s
  } catch {
    return null
  }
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
    const theme = customThemeStat(storeDir)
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
    if (customThemeStat(storeDir)) serveFile(req, res, join(storeDir, CUSTOM_THEME_FILE), { cacheSeconds: 86400 })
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
