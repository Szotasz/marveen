// The dashboard's libraries come from web/vendor: exact, unchanged files, served by name, and no page under web/ loads
// a program or a stylesheet from another address.
import { describe, it, expect, afterAll } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gunzipSync } from 'node:zlib'
import { tryHandleStatic, VENDOR_FILES } from '../web/routes/static.js'

const WEB = join(__dirname, '..', '..', 'web')
const VENDOR = join(WEB, 'vendor')
const read = (...p: string[]) => readFileSync(join(WEB, ...p), 'utf-8')

// Of the files in the npm packages @xterm/xterm 5.5.0, @xterm/addon-fit 0.10.0 and qrcode-generator 2.0.4.
const SUMS: Record<string, string> = {
  'xterm-5.5.0.css': 'ba8e6985669488981ccf40c0cefe3aba80722cb6c92de7ad628b0bd717faf2b6',
  'xterm-5.5.0.js': '1f991ac3b4b283ebf96e60ae23a00a52765dd3a2e46fa6fdda9f1aab032f7495',
  'addon-fit-0.10.0.js': 'bdaefa370b1bfc42ee88d46fe6072400902a4d4b2d45cd93438dda9b23c97089',
  'qrcode-generator-2.0.4.js': '79ec86f82856005b1c887905cfccfcfbec3821ca61c7fd5a952faa5f778f791c',
}

interface Reply { handled: boolean; status: number; headers: Record<string, string>; body: Buffer }
async function get(path: string, webDir = WEB, headers: Record<string, string> = {}): Promise<Reply> {
  const out: Reply = { handled: false, status: 0, headers: {}, body: Buffer.alloc(0) }
  const res = {
    writeHead(code: number, h: Record<string, string> = {}) {
      out.status = code
      for (const [k, v] of Object.entries(h)) out.headers[k.toLowerCase()] = String(v)
      return res
    },
    end(b?: Buffer | string) { if (b !== undefined) out.body = Buffer.from(b); return res },
  }
  out.handled = await tryHandleStatic({ req: { headers }, res, path, method: 'GET', url: new URL('http://x/') } as never, webDir)
  return out
}

const temp = mkdtempSync(join(tmpdir(), 'dashboard-vendor-'))
afterAll(() => rmSync(temp, { recursive: true, force: true }))

describe('the libraries in web/vendor', () => {
  it('are the exact published files, the ones the README names, with their licences', () => {
    const readme = read('vendor', 'README.md')
    for (const [file, sum] of Object.entries(SUMS)) {
      expect(createHash('sha256').update(readFileSync(join(VENDOR, file))).digest('hex'), file).toBe(sum)
      const row = readme.split('\n').find((l) => l.startsWith(`| \`${file}\` |`))
      expect(row, file).toContain(`\`${sum}\``)
    }
    expect(readdirSync(VENDOR).sort()).toEqual([
      'README.md', 'addon-fit-0.10.0.LICENSE.txt', 'xterm-5.5.0.LICENSE.txt', ...Object.keys(SUMS),
    ].sort())
    for (const f of ['addon-fit-0.10.0.LICENSE.txt', 'xterm-5.5.0.LICENSE.txt']) expect(read('vendor', f)).toContain('Permission is hereby granted, free of charge')
    expect(read('vendor', 'qrcode-generator-2.0.4.js').slice(0, 600)).toMatch(/Copyright \(c\) 2009 Kazuhiko Arase[\s\S]*Licensed under the MIT license/)
  })

  it('are served whole, each with its own type; index.html loads each of them once', async () => {
    expect([...VENDOR_FILES.keys()].sort()).toEqual(Object.keys(SUMS).sort())
    const html = read('index.html')
    for (const [file, kind] of VENDOR_FILES) {
      const r = await get(`/vendor/${file}`)
      expect(r, file).toMatchObject({
        handled: true,
        status: 200,
        headers: {
          'content-type': kind === 'css' ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8',
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, max-age=86400',
        },
      })
      expect(createHash('sha256').update(r.body).digest('hex'), file).toBe(SUMS[file])
      const tag = kind === 'css' ? `<link rel="stylesheet" href="/vendor/${file}">` : `<script src="/vendor/${file}"></script>`
      expect(html.split(tag), file).toHaveLength(2)
    }
    const packed = await get('/vendor/xterm-5.5.0.js', WEB, { 'accept-encoding': 'gzip' })
    expect(packed.headers['content-encoding']).toBe('gzip')
    expect(createHash('sha256').update(gunzipSync(packed.body)).digest('hex')).toBe(SUMS['xterm-5.5.0.js'])
  })

  it('nothing else is served from there', async () => {
    const web = join(temp, 'web')
    mkdirSync(join(web, 'vendor'), { recursive: true })
    writeFileSync(join(web, 'secret.txt'), 'SECRET')
    writeFileSync(join(web, 'vendor', 'other.js'), 'SECRET')
    writeFileSync(join(web, 'vendor', 'README.md'), 'SECRET')
    symlinkSync(join(web, 'secret.txt'), join(web, 'vendor', 'xterm-5.5.0.js'))
    for (const name of ['', 'other.js', 'README.md', '../secret.txt', '..%2Fsecret.txt', 'xterm-5.5.0.js', 'xterm-5.5.0.css', 'XTERM-5.5.0.CSS', 'constructor']) {
      expect(await get(`/vendor/${name}`, web), name).toEqual({ handled: true, status: 404, headers: {}, body: Buffer.alloc(0) })
    }
  })
})

describe('the pages under web/', () => {
  const OUTSIDE = '(?:https?:)?//'
  const LOADS: Array<[RegExp, RegExp]> = [
    [/\.html$/, new RegExp(`<(?:script|link|iframe|embed|object)\\b[^>]*\\s(?:src|href|data)\\s*=\\s*["']?${OUTSIDE}`, 'i')],
    [/\.(?:html|css)$/, new RegExp(`@import\\s+(?:url\\(\\s*)?["']?${OUTSIDE}|url\\(\\s*["']?${OUTSIDE}`, 'i')],
    [/\.(?:html|js)$/, new RegExp(`\\b(?:import|importScripts)\\s*\\(\\s*["'\`]${OUTSIDE}|\\bfrom\\s+["']${OUTSIDE}`, 'i')],
  ]
  const outsideLoad = (name: string, text: string) => LOADS.some(([files, load]) => files.test(name) && load.test(text))

  it('load no program and no stylesheet from another address', () => {
    const files = (readdirSync(WEB, { recursive: true }) as string[]).filter((f) => /\.(?:html|css|js)$/.test(f) && !f.startsWith('vendor'))
    for (const f of ['index.html', 'operator.html', 'colleague.html', 'video-review.html', 'app.js', 'style.css']) expect(files).toContain(f)
    expect(files.filter((f) => outsideLoad(f, read(f)))).toEqual([])
  })

  it('the check above sees each way of doing it', () => {
    for (const [name, text] of [
      ['a.html', '<script src="https://example.com/a.js"></script>'],
      ['a.html', '<script defer\n  src=\'//example.com/a.js\'></script>'],
      ['a.html', '<link rel="stylesheet" href="https://example.com/a.css">'],
      ['a.html', '<style>@import "https://example.com/a.css";</style>'],
      ['a.css', '@import url(https://example.com/a.css);'],
      ['a.css', '@font-face { src: url("//example.com/a.woff2") }'],
      ['a.js', "await import('https://example.com/a.js')"],
      ['a.js', "import x from 'https://example.com/a.js'"],
    ]) expect(outsideLoad(name, text), text).toBe(true)
    expect(outsideLoad('a.html', '<script src="/app.js"></script> <a href="https://example.com/">x</a>')).toBe(false)
  })
})
