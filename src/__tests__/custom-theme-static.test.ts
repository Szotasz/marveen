// Optional install-local dashboard theme (GH #2868): store/custom-theme.css.
// The file is served from ONE fixed path, only when it is a regular file of a
// bounded size, as text/css; index.html links it only when it is there, so an
// install without the file gets byte-identical index.html (and ETag) and no
// extra request. Driven through tryHandleStatic with a temp web dir and a temp
// store dir, so nothing under the checkout's own store/ is read.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, linkSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { tryHandleStatic, CUSTOM_THEME_MARKER, CUSTOM_THEME_MAX_BYTES } from '../web/routes/static.js'

// CUSTOMTHEMERACE1204: the theme is off unless .env turns it on (config.DASHBOARD_CUSTOM_THEME, read at boot);
// these tests drive the flag.
const themeFlag = vi.hoisted(() => ({ on: true }))
vi.mock('../config.js', async (orig) => {
  const m = await orig<typeof import('../config.js')>()
  return { ...m, get DASHBOARD_CUSTOM_THEME() { return themeFlag.on } }
})

const INDEX = [
  '<!DOCTYPE html>',
  '<html lang="hu" data-theme="light">',
  '<head>',
  '  <link rel="stylesheet" href="/style.css">',
  '  <meta name="apple-mobile-web-app-title" content="Marveen">',
  '</head>',
  '<body><script src="/app.js"></script></body>',
  '</html>',
].join('\n')

const THEME_BLOCK = '[data-theme="custom"] { --theme-base: dark; --bg: #000000; }\n'
const THEME = `${CUSTOM_THEME_MARKER}\n${THEME_BLOCK}`

let root: string
let webDir: string
let storeDir: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'custom-theme-'))
  webDir = join(root, 'web')
  storeDir = join(root, 'store')
  mkdirSync(webDir)
  mkdirSync(storeDir)
  writeFileSync(join(webDir, 'index.html'), INDEX)
  writeFileSync(join(webDir, 'style.css'), ':root { --bg: #fff; }')
  writeFileSync(join(webDir, 'app.js'), '// app')
  // A real CSS file next to the store one: a path parameter that reached it
  // would be served, so its absence from every answer below means something.
  writeFileSync(join(root, 'other.css'), 'body { color: red }')
  themeFlag.on = true
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

interface Captured { status: number; headers: Record<string, string>; body: string; handled: boolean }

async function get(path: string, headers: Record<string, string> = {}): Promise<Captured> {
  const out: Captured = { status: 0, headers: {}, body: '', handled: false }
  const res: any = {
    writeHead(code: number, h?: Record<string, string>) { out.status = code; out.headers = h ?? {}; return res },
    end(b?: string | Buffer) { out.body = b === undefined ? '' : String(b); return res },
  }
  const req: any = { headers }
  const ctx = { req, res, path, method: 'GET', url: new URL(`http://x${path}`) } as any
  out.handled = await tryHandleStatic(ctx, webDir, storeDir)
  return out
}

describe('store/custom-theme.css absent (default install)', () => {
  it('index.html is served byte-for-byte as before: no theme link, same ETag shape', async () => {
    const r = await get('/')
    expect(r.status).toBe(200)
    expect(r.body).not.toContain('custom-theme')
    expect(r.body).toContain('<link rel="stylesheet" href="/style.css?v=')
    // Exactly the four parts the ETag had before the hook: no fifth theme token.
    expect(r.headers.ETag.split('-').length).toBe(INDEX_ETAG_PARTS)
  })

  it('/custom-theme.css answers 404 (handled, nothing served)', async () => {
    const r = await get('/custom-theme.css')
    expect(r.handled).toBe(true)
    expect(r.status).toBe(404)
  })
})

describe('off unless the install turns it on (CUSTOMTHEMERACE1204)', () => {
  beforeEach(() => writeFileSync(join(storeDir, 'custom-theme.css'), THEME))

  it('off: a valid file is not served and not linked', async () => {
    themeFlag.on = false
    const css = await get('/custom-theme.css')
    expect(css.handled).toBe(true)
    expect(css.status).toBe(404)
    expect(css.body).toBe('')
    const index = await get('/')
    expect(index.body).not.toContain('custom-theme')
    expect(index.headers.ETag.split('-').length).toBe(INDEX_ETAG_PARTS)
  })
})

// The pre-hook index ETag: "<mtimeMs>-<size>-<appVer>-<styleVer>", where each
// version is "<mtime36>-<size36>": 1 + 1 + 2 + 2 dash-separated parts. mtimeMs
// can carry a fraction but no dash, so the count is stable.
const INDEX_ETAG_PARTS = 6

describe('store/custom-theme.css present', () => {
  beforeEach(() => writeFileSync(join(storeDir, 'custom-theme.css'), THEME))

  it('is served from the fixed path as text/css', async () => {
    const r = await get('/custom-theme.css')
    expect(r.handled).toBe(true)
    expect(r.status).toBe(200)
    expect(r.headers['Content-Type']).toBe('text/css; charset=utf-8')
    expect(r.body).toBe(THEME)
  })

  it('keeps the static-asset caching shape: mtime-size ETag, versioned max-age, 304 on a match', async () => {
    const st = statSync(join(storeDir, 'custom-theme.css'))
    const r = await get('/custom-theme.css')
    expect(r.headers.ETag).toBe(`"${st.mtimeMs}-${st.size}"`)
    expect(r.headers['Cache-Control']).toBe('private, max-age=86400')
    const again = await get('/custom-theme.css', { 'if-none-match': r.headers.ETag })
    expect(again.status).toBe(304)
    expect(again.body).toBe('')
  })

  it('index.html links it right after style.css, versioned, with a stable id', async () => {
    const r = await get('/')
    expect(r.status).toBe(200)
    const style = r.body.indexOf('/style.css?v=')
    const theme = r.body.indexOf('<link rel="stylesheet" id="customThemeCss" href="/custom-theme.css?v=')
    expect(style).toBeGreaterThan(-1)
    expect(theme).toBeGreaterThan(style)
    // The theme version is part of the ETag, so editing the file busts a cached index.
    expect(r.headers.ETag.split('-').length).toBe(INDEX_ETAG_PARTS + 2)
  })

  it('a changed theme file changes the index ETag', async () => {
    const a = (await get('/')).headers.ETag
    writeFileSync(join(storeDir, 'custom-theme.css'), THEME + '/* more */\n')
    const b = (await get('/')).headers.ETag
    expect(b).not.toBe(a)
  })
})

describe('no path parameter, no traversal', () => {
  beforeEach(() => writeFileSync(join(storeDir, 'custom-theme.css'), THEME))

  it.each([
    '/custom-theme.css/../other.css',
    '/custom-theme.css/x',
    '/custom-theme/other.css',
    '/store/custom-theme.css',
    '/custom-theme.css.bak',
    '/other.css',
    '/../other.css',
    '/custom-theme.css%2F..%2Fother.css',
  ])('%s is not the theme route and serves nothing', async (p) => {
    const r = await get(p)
    // Either not handled here at all (falls to the router 404) or a 404.
    if (r.handled) expect(r.status).toBe(404)
    expect(r.body).not.toContain('color: red')
    expect(r.body).not.toBe(THEME)
  })
})

describe('only a regular, bounded file counts', () => {
  it('a symlink at the fixed path is ignored (404, not linked), even to a valid theme', async () => {
    writeFileSync(join(root, 'elsewhere.css'), THEME)
    symlinkSync(join(root, 'elsewhere.css'), join(storeDir, 'custom-theme.css'))
    expect((await get('/custom-theme.css')).status).toBe(404)
    expect((await get('/')).body).not.toContain('custom-theme')
  })

  // Security review on #3283: lstat sees a hard link as a plain regular file,
  // so a hard link to a secret made the public route serve the secret. The
  // file must be the ONLY name of its inode (nlink === 1).
  it('a hard link at the fixed path is ignored (404, not linked), the target is never served', async () => {
    writeFileSync(join(storeDir, '.dashboard-token'), 'SECRET-TOKEN-VALUE')
    linkSync(join(storeDir, '.dashboard-token'), join(storeDir, 'custom-theme.css'))
    const r = await get('/custom-theme.css')
    expect(r.status).toBe(404)
    expect(r.body).not.toContain('SECRET-TOKEN-VALUE')
    expect((await get('/')).body).not.toContain('custom-theme')
  })

  it('a theme file that is itself hard-linked elsewhere is ignored too', async () => {
    writeFileSync(join(storeDir, 'custom-theme.css'), THEME)
    linkSync(join(storeDir, 'custom-theme.css'), join(root, 'second-name.css'))
    expect((await get('/custom-theme.css')).status).toBe(404)
    expect((await get('/')).body).not.toContain('custom-theme')
  })

  it('a directory at the fixed path is ignored', async () => {
    mkdirSync(join(storeDir, 'custom-theme.css'))
    expect((await get('/custom-theme.css')).status).toBe(404)
    expect((await get('/')).body).not.toContain('custom-theme')
  })

  it('a file over the size cap is ignored', async () => {
    writeFileSync(join(storeDir, 'custom-theme.css'), THEME.padEnd(CUSTOM_THEME_MAX_BYTES + 1))
    expect((await get('/custom-theme.css')).status).toBe(404)
    expect((await get('/')).body).not.toContain('custom-theme')
  })

  it('an empty file is ignored', async () => {
    writeFileSync(join(storeDir, 'custom-theme.css'), '')
    expect((await get('/custom-theme.css')).status).toBe(404)
    expect((await get('/')).body).not.toContain('custom-theme')
  })
})

// CUSTOMTHEMERACE1204: the content decides. The path and link checks all pass here, which is the state a
// swap race fakes, so these need no timing.
describe('only a file that starts with the marker counts', () => {
  const refused: Array<[string, string]> = [
    ['another file', 'TOP-SECRET-VALUE\n'],
    ['a theme without the marker', THEME_BLOCK],
    ['a BOM before the marker', `\uFEFF${THEME}`],
    ['a space before the marker', ` ${THEME}`],
    ['an empty line before the marker', `\n${THEME}`],
    ['the marker further down', `TOP-SECRET-VALUE\n${THEME}`],
    ['a cut-off marker', CUSTOM_THEME_MARKER.slice(0, -1)],
  ]
  it.each(refused)('%s is ignored: 404, empty body, no trace in index.html', async (_name, content) => {
    const plain = await get('/')
    writeFileSync(join(storeDir, 'custom-theme.css'), content)
    const css = await get('/custom-theme.css')
    expect(css.status).toBe(404)
    expect(css.body).toBe('')
    expect(css.headers).toEqual({})
    const index = await get('/')
    expect(index.body).toBe(plain.body)
    expect(index.headers.ETag).toBe(plain.headers.ETag)
  })
})

describe('swap race: a hard link renamed over the path and back', () => {
  // Security review on #3283 (head 5fe846cc): a second process keeps renaming a
  // hard link to a secret over the theme path and a benign file back over it. The
  // open can land on the secret while it has two names, and the benign rename drops
  // it back to nlink === 1 before the fstat. The marker check on the body
  // is what refuses it (CUSTOMTHEMERACE1204). This run depends on timing, so it only adds
  // to the tests above and to custom-theme-content-check.test.ts.
  it.each([
    ['off, the default', false],
    ['on', true],
  ])('never serves the secret while the path is being swapped (the theme %s)', async (_name, on) => {
    themeFlag.on = on
    const secret = join(root, 'secret.txt')
    writeFileSync(secret, 'TOP-SECRET-VALUE\n')
    writeFileSync(join(storeDir, 'custom-theme.css'), THEME)
    const swapper = `
      const fs = require('node:fs'), p = require('node:path')
      const [store, secret, theme, ms] = process.argv.slice(1)
      const target = p.join(store, 'custom-theme.css'), a = p.join(store, 'a.tmp'), b = p.join(store, 'b.tmp')
      const end = Date.now() + Number(ms)
      while (Date.now() < end) {
        try { fs.unlinkSync(a) } catch {}
        fs.linkSync(secret, a); fs.renameSync(a, target)
        fs.writeFileSync(b, theme); fs.renameSync(b, target)
      }`
    const { spawn } = await import('node:child_process')
    const child = spawn(process.execPath, ['-e', swapper, storeDir, secret, THEME, '2500'], { stdio: 'ignore' })
    const done = new Promise<void>((resolve) => child.on('exit', () => resolve()))
    let exited = false
    void done.then(() => { exited = true })
    let leaks = 0
    let served = 0
    let answers = 0
    // get() is synchronous underneath, so the loop must yield now and then, or the
    // child's exit event never runs; the deadline is a backstop for the same reason.
    const deadline = Date.now() + 10_000
    while (!exited && Date.now() < deadline) {
      if (answers % 200 === 0) await new Promise((r) => setImmediate(r))
      const r = await get('/custom-theme.css')
      answers++
      if (r.body.includes('TOP-SECRET')) leaks++
      else if (r.status === 200) served++
    }
    await done
    expect(answers).toBeGreaterThan(1000)
    if (!on) expect(served).toBe(0)
    expect(leaks).toBe(0)
  }, 20_000)
})
