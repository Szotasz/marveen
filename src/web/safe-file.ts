// AVATARSROUTE1203: serving a file that something other than the build put on disk (an agent's own avatar, the store
// avatars, the web/avatars and web/icons pictures, the two language files, the libraries in web/vendor), without
// following it elsewhere.
//
// Measured before this module (a sandbox install, a fake secret, no session): a symlink, a hard link, or a plain copy
// of a text file in an agent's avatar.png came back at the PUBLIC /api/agents/<name>/avatar as image/png with the
// file's content; the same through the store avatars and a png-named symlink in web/avatars or web/icons; a .html and
// a .svg in web/avatars and web/icons were served as text/html and image/svg+xml on the owner's origin; no response
// had nosniff. serveFile follows the path (statSync, readFileSync), so whatever the name points at goes out.
//
// The layers, each refusing with the SAME bare 404 (no body, no header) a missing file gets, so the answer never
// tells whether a file exists; the log gets the path and the reason, never the content:
//   1. the base directory itself is not a link (its LAST component only: an install may sit under a linked parent,
//      macOS /tmp and /var, a linked home, a container volume), and the real path (realpath, so a symlinked
//      intermediate directory is resolved too) lies under the real base directory;
//   2. the file is opened with O_NOFOLLOW (a symlink as the last component is refused by the kernel) and O_NONBLOCK
//      (a FIFO put at the name would otherwise block the open, and the request, forever);
//   3. fstat on the descriptor: a regular file, one link (a hard link to another file has two), at most 8 MB, and
//      the same inode the real path named when 1 checked it (a directory swapped for a link in between is refused);
//   4. the body is read from that descriptor, and afterwards the descriptor and the path are checked again (same
//      inode and device, still one link, same size): a swap between the open and the read is refused;
//   5. an image must START with a PNG, JPEG or WebP signature, and its Content-Type comes from that signature, not
//      from the name (a copied text file, an HTML or SVG page are refused); a language file is served as JavaScript;
//   6. X-Content-Type-Options: nosniff on every file served (a bare 404 has nothing to sniff).
import type http from 'node:http'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { sep } from 'node:path'
import { gzipSync } from 'node:zlib'
import { etagMatches } from './http-helpers.js'
import { logger } from '../logger.js'

/** 'text': read only, never served (SKILLAPPROVEGZ1221 F1, a live skill's file read for the card). */
export type ContainedKind = 'image' | 'js' | 'css' | 'text'
export const CONTAINED_FILE_MAX_BYTES = 8 * 1024 * 1024
const JS_TYPE = 'application/javascript; charset=utf-8'
const CSS_TYPE = 'text/css; charset=utf-8'
const TEXT_TYPE = 'text/plain; charset=utf-8'

/** The image type a body starts with, or null. PNG, JPEG and WebP only: no SVG (it can carry a script). */
export function imageTypeOf(body: Buffer): string | null {
  if (body.length >= 8 && body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return 'image/jpeg'
  if (body.length >= 12 && body.toString('latin1', 0, 4) === 'RIFF' && body.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

export type ContainedRead =
  | { ok: true; body: Buffer; type: string; mtime: Date; mtimeMs: number; size: number }
  | { ok: false; reason: string }

/**
 * Read `filePath` under `baseDir` through every layer above. Never throws. The test hooks run between the realpath
 * check and the open (`afterResolve`, layer 3's inode check) and between the open and the read (`afterOpen`, layer 4),
 * so a test can swap the file or a directory there; no route passes them.
 */
export function readContainedFile(
  baseDir: string, filePath: string, kind: ContainedKind,
  testHooks: { afterResolve?: () => void; afterOpen?: () => void } = {},
): ContainedRead {
  let fd = -1
  try {
    let realBase: string
    let realFile: string
    try {
      // A base directory replaced by a link would move the containment check to wherever the link points.
      if (lstatSync(baseDir).isSymbolicLink()) return { ok: false, reason: 'base-is-a-link' }
      realBase = realpathSync(baseDir)
      realFile = realpathSync(filePath)
    } catch {
      return { ok: false, reason: 'missing' }
    }
    if (!realFile.startsWith(realBase + sep)) return { ok: false, reason: 'outside-base' }
    // The inode the checked real path named AT CHECK TIME: after the open, the descriptor must be that file. (An lstat
    // after the open would follow a directory swapped for a link in between, and see the new file.)
    const resolved = lstatSync(realFile)
    testHooks.afterResolve?.()
    try {
      fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    } catch {
      return { ok: false, reason: 'not-openable-or-symlink' }
    }
    const st = fstatSync(fd)
    if (!st.isFile()) return { ok: false, reason: 'not-a-regular-file' }
    if (st.nlink !== 1) return { ok: false, reason: 'hard-linked' }
    if (st.size > CONTAINED_FILE_MAX_BYTES) return { ok: false, reason: 'too-large' }
    if (resolved.ino !== st.ino || resolved.dev !== st.dev) return { ok: false, reason: 'path-changed' }
    testHooks.afterOpen?.()
    const body = Buffer.alloc(st.size)
    let off = 0
    while (off < st.size) {
      const n = readSync(fd, body, off, st.size - off, off)
      if (n <= 0) break
      off += n
    }
    if (off !== st.size) return { ok: false, reason: 'short-read' }
    const after = fstatSync(fd)
    const atPath = lstatSync(filePath)
    if (after.ino !== st.ino || after.dev !== st.dev || after.nlink !== 1 || after.size !== st.size
      || atPath.isSymbolicLink() || atPath.ino !== st.ino || atPath.dev !== st.dev) {
      return { ok: false, reason: 'changed-while-read' }
    }
    const type = kind === 'js' ? JS_TYPE : kind === 'css' ? CSS_TYPE : kind === 'text' ? TEXT_TYPE : imageTypeOf(body)
    if (type === null) return { ok: false, reason: 'not-an-image' }
    return { ok: true, body, type, mtime: st.mtime, mtimeMs: st.mtimeMs, size: st.size }
  } catch {
    return { ok: false, reason: 'error' }
  } finally {
    if (fd >= 0) try { closeSync(fd) } catch { /* already closed */ }
  }
}

function acceptsGzip(req: http.IncomingMessage): boolean {
  const ae = req.headers['accept-encoding']
  return typeof ae === 'string' && /\bgzip\b/.test(ae)
}

/**
 * Serve `filePath` (under `baseDir`) the way serveFile does (ETag, Last-Modified, 304, the same Cache-Control,
 * gzip for a large language file), or a bare 404 for every refusal. A route that should require a login checks the
 * session itself before calling this (the public avatar paths are listed in auth-gate.ts).
 */
export function serveContainedFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  baseDir: string,
  filePath: string,
  kind: ContainedKind,
  opts: { cacheSeconds?: number } = {},
): void {
  const r = readContainedFile(baseDir, filePath, kind)
  if (!r.ok) {
    if (r.reason !== 'missing') logger.warn({ path: filePath, reason: r.reason }, 'refused to serve a file (AVATARSROUTE1203)')
    // Byte for byte the bare 404 the routes give a file that is not there (`res.writeHead(404); res.end()`): no body,
    // no extra header, so a refused file and a missing one cannot be told apart.
    res.writeHead(404)
    res.end()
    return
  }
  const cacheControl = opts.cacheSeconds ? `private, max-age=${opts.cacheSeconds}` : 'no-cache'
  const wantGzip = kind === 'js' && r.size > 1024 && acceptsGzip(req)
  const etag = wantGzip ? `"${r.mtimeMs}-${r.size}-gz"` : `"${r.mtimeMs}-${r.size}"`
  const common: Record<string, string> = {
    ETag: etag,
    'Last-Modified': r.mtime.toUTCString(),
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
    ...(kind === 'js' ? { Vary: 'Accept-Encoding' } : {}),
  }
  if (etagMatches(req.headers['if-none-match'], etag)) {
    res.writeHead(304, common)
    res.end()
    return
  }
  res.writeHead(200, { ...common, 'Content-Type': r.type, ...(wantGzip ? { 'Content-Encoding': 'gzip' } : {}) })
  res.end(wantGzip ? gzipSync(r.body) : r.body)
}
