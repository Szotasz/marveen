// AVATARSROUTE1203: the public avatar and picture routes, on a REAL file system. Measured before the fix (a sandbox
// install, a fake secret, no session): a symlink, a hard link or a copied text file at an avatar path came back as
// image/png with the file's content, and an HTML or SVG page in web/avatars or web/icons was served on the owner's
// origin. Every case here is a payload against one layer of readContainedFile, then the same through the routes.
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, linkSync, copyFileSync, renameSync, realpathSync, openSync, ftruncateSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { execFileSync } from 'node:child_process'

const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'safe-file-')))
const STORE = join(tmpRoot, 'store')
const WEB = join(tmpRoot, 'web')
const AGENTS = join(tmpRoot, 'agents')
const OUTSIDE = join(tmpRoot, 'outside')
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  PROJECT_ROOT: tmpRoot,
  STORE_DIR: join(tmpRoot, 'store'),
}))

const { readContainedFile, imageTypeOf, CONTAINED_FILE_MAX_BYTES } = await import('../web/safe-file.js')
const { tryHandleStatic } = await import('../web/routes/static.js')
const { tryHandleMarveen } = await import('../web/routes/marveen.js')
const { tryHandleAgents } = await import('../web/routes/agents.js')
const { initDatabase } = await import('../db.js')

const SIG = {
  png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  webp: Buffer.concat([Buffer.from('RIFF'), Buffer.from([1, 2, 3, 4]), Buffer.from('WEBP')]),
}
const img = (kind: keyof typeof SIG) => Buffer.concat([SIG[kind], Buffer.from('-image-body')])
const SECRET = 'FAKE-SECRET-not-a-real-key'

beforeEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true })
  for (const d of [STORE, join(WEB, 'avatars'), join(WEB, 'icons'), join(WEB, 'lang'), join(AGENTS, 'probe'), OUTSIDE]) mkdirSync(d, { recursive: true })
  writeFileSync(join(OUTSIDE, 'secret.txt'), SECRET)
  writeFileSync(join(OUTSIDE, 'avatar.png'), img('png'))
})
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }))

describe('readContainedFile: each layer refuses its payload', () => {
  const base = () => join(WEB, 'avatars')
  const at = (n: string) => join(base(), n)

  it('a real PNG, JPEG and WebP pass, typed from the signature, not the name', () => {
    writeFileSync(at('a.png'), img('png'))
    writeFileSync(at('b.png'), img('jpeg'))
    writeFileSync(at('c.png'), img('webp'))
    expect(readContainedFile(base(), at('a.png'), 'image')).toMatchObject({ ok: true, type: 'image/png' })
    expect(readContainedFile(base(), at('b.png'), 'image')).toMatchObject({ ok: true, type: 'image/jpeg' })
    expect(readContainedFile(base(), at('c.png'), 'image')).toMatchObject({ ok: true, type: 'image/webp' })
  })

  it('a missing file is refused as missing', () => {
    expect(readContainedFile(base(), at('none.png'), 'image')).toEqual({ ok: false, reason: 'missing' })
  })

  it('a symlink to a secret outside the base is refused (the real path is outside)', () => {
    symlinkSync(join(OUTSIDE, 'secret.txt'), at('link.png'))
    expect(readContainedFile(base(), at('link.png'), 'image')).toEqual({ ok: false, reason: 'outside-base' })
  })

  it('a symlink to a real image INSIDE the base is refused too (O_NOFOLLOW)', () => {
    writeFileSync(at('real.png'), img('png'))
    symlinkSync(at('real.png'), at('alias.png'))
    expect(readContainedFile(base(), at('alias.png'), 'image')).toEqual({ ok: false, reason: 'not-openable-or-symlink' })
  })

  it('a symlinked INTERMEDIATE directory is refused (agents/<name> itself a link)', () => {
    rmSync(join(AGENTS, 'probe'), { recursive: true })
    symlinkSync(OUTSIDE, join(AGENTS, 'probe'))
    expect(readContainedFile(AGENTS, join(AGENTS, 'probe', 'avatar.png'), 'image')).toEqual({ ok: false, reason: 'outside-base' })
  })

  it('a base directory that is itself a link is refused; a real base under a linked PARENT is served', () => {
    // the base replaced by a link to a directory holding a real image and a secret
    const linkedBase = join(tmpRoot, 'linked-base')
    symlinkSync(OUTSIDE, linkedBase)
    expect(readContainedFile(linkedBase, join(linkedBase, 'avatar.png'), 'image')).toEqual({ ok: false, reason: 'base-is-a-link' })
    // an install that lives under a linked parent (macOS /var, a linked home, a container volume) keeps working
    const realParent = join(tmpRoot, 'real-parent')
    mkdirSync(join(realParent, 'avatars'), { recursive: true })
    writeFileSync(join(realParent, 'avatars', 'ok.png'), img('png'))
    const linkedParent = join(tmpRoot, 'linked-parent')
    symlinkSync(realParent, linkedParent)
    expect(readContainedFile(join(linkedParent, 'avatars'), join(linkedParent, 'avatars', 'ok.png'), 'image')).toMatchObject({ ok: true, type: 'image/png' })
  })

  it('a hard link (to a secret, or to a real image) is refused', () => {
    linkSync(join(OUTSIDE, 'secret.txt'), at('hard.png'))
    expect(readContainedFile(base(), at('hard.png'), 'image')).toEqual({ ok: false, reason: 'hard-linked' })
    linkSync(join(OUTSIDE, 'avatar.png'), at('hard2.png'))
    expect(readContainedFile(base(), at('hard2.png'), 'image')).toEqual({ ok: false, reason: 'hard-linked' })
  })

  it('a copied text file, an HTML and an SVG page are refused (not an image)', () => {
    copyFileSync(join(OUTSIDE, 'secret.txt'), at('copy.png'))
    writeFileSync(at('page.png'), '<html><script>1</script></html>')
    writeFileSync(at('pic.png'), '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>')
    for (const f of ['copy.png', 'page.png', 'pic.png']) expect(readContainedFile(base(), at(f), 'image'), f).toEqual({ ok: false, reason: 'not-an-image' })
  })

  it('a file over 8 MB is refused', () => {
    const fd = openSync(at('big.png'), 'w')
    ftruncateSync(fd, CONTAINED_FILE_MAX_BYTES + 1)
    closeSync(fd)
    expect(readContainedFile(base(), at('big.png'), 'image')).toEqual({ ok: false, reason: 'too-large' })
  })

  it('a swap between the open and the read is refused (renamed away, another file put in place)', () => {
    writeFileSync(at('swap.png'), img('png'))
    const r = readContainedFile(base(), at('swap.png'), 'image', {
      afterOpen: () => { renameSync(at('swap.png'), at('gone.png')); writeFileSync(at('swap.png'), img('png')) },
    })
    expect(r).toEqual({ ok: false, reason: 'changed-while-read' })
  })

  it('a hard link made between the open and the read is refused (nlink re-checked)', () => {
    writeFileSync(at('late.png'), img('png'))
    const r = readContainedFile(base(), at('late.png'), 'image', { afterOpen: () => linkSync(at('late.png'), join(OUTSIDE, 'late-copy.png')) })
    expect(r).toEqual({ ok: false, reason: 'changed-while-read' })
  })

  it('a FIFO at the name is refused at once, not waited on (O_NONBLOCK and the regular-file check)', () => {
    execFileSync('mkfifo', [at('pipe.png')])
    const t0 = Date.now()
    expect(readContainedFile(base(), at('pipe.png'), 'image')).toEqual({ ok: false, reason: 'not-a-regular-file' })
    expect(Date.now() - t0).toBeLessThan(2000)
  })

  it('an intermediate directory swapped for a link between the realpath check and the open is refused', () => {
    writeFileSync(join(AGENTS, 'probe', 'avatar.png'), img('png'))
    const r = readContainedFile(AGENTS, join(AGENTS, 'probe', 'avatar.png'), 'image', {
      afterResolve: () => { renameSync(join(AGENTS, 'probe'), join(AGENTS, 'probe-old')); symlinkSync(OUTSIDE, join(AGENTS, 'probe')) },
    })
    expect(r).toEqual({ ok: false, reason: 'path-changed' })
  })

  it('a language file: a real one passes as JavaScript without a signature; a symlinked one is refused', () => {
    writeFileSync(join(WEB, 'lang', 'hu.js'), 'window._i18n = {}')
    expect(readContainedFile(join(WEB, 'lang'), join(WEB, 'lang', 'hu.js'), 'js')).toMatchObject({ ok: true, type: 'application/javascript; charset=utf-8' })
    symlinkSync(join(OUTSIDE, 'secret.txt'), join(WEB, 'lang', 'en.js'))
    expect(readContainedFile(join(WEB, 'lang'), join(WEB, 'lang', 'en.js'), 'js').ok).toBe(false)
  })

  it('imageTypeOf knows exactly PNG, JPEG and WebP', () => {
    expect(imageTypeOf(img('png'))).toBe('image/png')
    expect(imageTypeOf(Buffer.from('<svg'))).toBeNull()
    expect(imageTypeOf(Buffer.from('GIF89a'))).toBeNull()
  })
})

type Resp = { status: number; headers: Record<string, string>; body: string }
function capture(): { res: any; out: Resp } {
  const out: Resp = { status: 0, headers: {}, body: '' }
  const res: any = {
    setHeader(k: string, v: string) { out.headers[k.toLowerCase()] = v },
    writeHead(s: number, h: Record<string, string> = {}) { out.status = s; for (const [k, v] of Object.entries(h)) out.headers[k.toLowerCase()] = String(v); return res },
    end(b?: Buffer | string) { if (b) out.body = Buffer.isBuffer(b) ? b.toString('latin1') : b; return res },
  }
  return { res, out }
}
function reqFor(path: string) {
  const req = Readable.from([]) as unknown as http.IncomingMessage
  req.headers = {}
  ;(req as any).url = path
  ;(req as any).method = 'GET'
  return req
}
const viaStatic = async (path: string) => { const { res, out } = capture(); await tryHandleStatic({ req: reqFor(path), res, path, method: 'GET', url: new URL(`http://x${path}`) } as never, WEB); return out }
const viaMarveen = async (path: string) => { const { res, out } = capture(); await tryHandleMarveen({ req: reqFor(path), res, path, method: 'GET', url: new URL(`http://x${path}`) } as never, WEB); return out }
const viaAgents = async (path: string) => { const { res, out } = capture(); await tryHandleAgents({ req: reqFor(path), res, path, method: 'GET', url: new URL(`http://x${path}`), auth: { kind: 'token' } } as never, WEB); return out }

describe('the routes: a refused file is the same bare 404 a missing one is, with nosniff; a real image passes', () => {
  initDatabase(':memory:')
  const refusedLike = (r: Resp, missing: Resp) => {
    expect(r.status).toBe(404)
    expect(r).toEqual(missing)
    expect(r.body).not.toContain(SECRET)
  }

  it('GET /api/agents/<name>/avatar: symlink, hard link, copied text, symlinked agent folder', async () => {
    const av = join(AGENTS, 'probe', 'avatar.png')
    const missing = await viaAgents('/api/agents/probe/avatar')
    for (const make of [() => symlinkSync(join(OUTSIDE, 'secret.txt'), av), () => linkSync(join(OUTSIDE, 'secret.txt'), av), () => copyFileSync(join(OUTSIDE, 'secret.txt'), av)]) {
      make()
      const r = await viaAgents('/api/agents/probe/avatar')
      // byte for byte the answer for an agent with no avatar at all: status, headers and body
      expect(r).toEqual(missing)
      rmSync(av)
    }
    writeFileSync(av, img('png'))
    const ok = await viaAgents('/api/agents/probe/avatar')
    expect(ok).toMatchObject({ status: 200, headers: { 'content-type': 'image/png', 'x-content-type-options': 'nosniff' } })
    rmSync(join(AGENTS, 'probe'), { recursive: true })
    symlinkSync(OUTSIDE, join(AGENTS, 'probe'))
    expect((await viaAgents('/api/agents/probe/avatar')).status).toBe(404)
    expect(missing.status).toBe(404)
  })

  it('GET /api/marveen/avatar and /api/marveen/owner-avatar: a symlink to a secret is a 404; a real image is 200', async () => {
    for (const [route, name] of [['/api/marveen/avatar', 'marveen-avatar.png'], ['/api/marveen/owner-avatar', 'owner-avatar.png']]) {
      symlinkSync(join(OUTSIDE, 'secret.txt'), join(STORE, name))
      const r = await viaMarveen(route)
      rmSync(join(STORE, name))
      expect(r, route).toEqual(await viaMarveen(route))
      expect(r.status, route).toBe(404)
      expect(r.body).not.toContain(SECRET)
      symlinkSync(join(OUTSIDE, 'secret.txt'), join(STORE, name))
      rmSync(join(STORE, name))
      writeFileSync(join(STORE, name), img('jpeg'))
      expect(await viaMarveen(route), route).toMatchObject({ status: 200, headers: { 'content-type': 'image/jpeg', 'x-content-type-options': 'nosniff' } })
    }
  })

  it('GET /avatars/ and /icons/: a png-named symlink, an HTML and an SVG page are refused like a missing file', async () => {
    for (const dir of ['avatars', 'icons']) {
      const missing = await viaStatic(`/${dir}/none.png`)
      symlinkSync(join(OUTSIDE, 'secret.txt'), join(WEB, dir, 'link.png'))
      refusedLike(await viaStatic(`/${dir}/link.png`), missing)
      writeFileSync(join(WEB, dir, 'page.html'), '<script>1</script>')
      writeFileSync(join(WEB, dir, 'pic.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>')
      expect((await viaStatic(`/${dir}/page.html`)).status).toBe(404)
      expect((await viaStatic(`/${dir}/pic.svg`)).status).toBe(404)
      // the name rule stays as defense in depth: a real PNG under an HTML name is not served either
      writeFileSync(join(WEB, dir, 'real.html'), img('png'))
      expect((await viaStatic(`/${dir}/real.html`)).status).toBe(404)
      writeFileSync(join(WEB, dir, 'ok.png'), img('png'))
      expect(await viaStatic(`/${dir}/ok.png`)).toMatchObject({ status: 200, headers: { 'content-type': 'image/png', 'x-content-type-options': 'nosniff' } })
    }
  })

  it('GET /avatars/ and /lang/: the served directory itself replaced by a link is refused like a missing file', async () => {
    const missingAvatar = await viaStatic('/avatars/none.png')
    const missingLang = await viaStatic('/lang/hu.js')
    rmSync(join(WEB, 'avatars'), { recursive: true })
    rmSync(join(WEB, 'lang'), { recursive: true })
    writeFileSync(join(OUTSIDE, 'hu.js'), SECRET)
    symlinkSync(OUTSIDE, join(WEB, 'avatars'))
    symlinkSync(OUTSIDE, join(WEB, 'lang'))
    refusedLike(await viaStatic('/avatars/avatar.png'), missingAvatar)
    refusedLike(await viaStatic('/lang/hu.js'), missingLang)
  })

  it('GET /lang/hu.js: a real file is JavaScript with nosniff; a symlinked one is refused like a missing file', async () => {
    const missing = await viaStatic('/lang/hu.js')
    writeFileSync(join(WEB, 'lang', 'hu.js'), 'window._i18n = {}')
    expect(await viaStatic('/lang/hu.js')).toMatchObject({ status: 200, headers: { 'content-type': 'application/javascript; charset=utf-8', 'x-content-type-options': 'nosniff' } })
    rmSync(join(WEB, 'lang', 'hu.js'))
    symlinkSync(join(OUTSIDE, 'secret.txt'), join(WEB, 'lang', 'hu.js'))
    refusedLike(await viaStatic('/lang/hu.js'), missing)
  })
})
