// CUSTOMTHEMERACE1204: the custom-theme swap race, replayed at fixed points instead of by chance.
// A hard link to a secret is at the theme path when it is opened; a benign file is renamed back
// over the path right after the open (so the descriptor's file has one name again by the fstat),
// and the hard link is renamed over the path again right before the post-read path check. The
// descriptor's link count and the path's inode are then each fine at their own moment; only the
// path's own link count, from the same lstat as its inode, shows the second name.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type * as FsModule from 'node:fs'

const hooks: { afterOpen?: () => void; beforeLstat?: () => void } = {}

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof FsModule>()
  return {
    ...real,
    openSync: ((...args: Parameters<typeof real.openSync>) => {
      const fd = real.openSync(...args)
      const h = hooks.afterOpen
      hooks.afterOpen = undefined
      h?.()
      return fd
    }) as typeof real.openSync,
    lstatSync: ((...args: Parameters<typeof real.lstatSync>) => {
      const h = hooks.beforeLstat
      hooks.beforeLstat = undefined
      h?.()
      return real.lstatSync(...args)
    }) as typeof real.lstatSync,
  }
})

const fs = await vi.importActual<typeof FsModule>('node:fs')
const { join } = await import('node:path')
const { tmpdir } = await import('node:os')
const { tryHandleStatic } = await import('../web/routes/static.js')

const THEME = '[data-theme="custom"] { --bg: #000000; }\n'
let root: string
let webDir: string
let storeDir: string

beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), 'custom-theme-window-'))
  webDir = join(root, 'web')
  storeDir = join(root, 'store')
  fs.mkdirSync(webDir)
  fs.mkdirSync(storeDir)
  fs.writeFileSync(join(webDir, 'index.html'), '<html><head><link rel="stylesheet" href="/style.css"></head></html>')
})

afterEach(() => {
  hooks.afterOpen = undefined
  hooks.beforeLstat = undefined
  fs.rmSync(root, { recursive: true, force: true })
})

async function getTheme(): Promise<{ status: number; body: string }> {
  const out = { status: 0, body: '' }
  const res: any = {
    writeHead(code: number) { out.status = code; return res },
    end(b?: string | Buffer) { out.body = b === undefined ? '' : String(b); return res },
  }
  const ctx = { req: { headers: {} }, res, path: '/custom-theme.css', method: 'GET', url: new URL('http://x/custom-theme.css') } as any
  await tryHandleStatic(ctx, webDir, storeDir)
  return out
}

describe('custom theme: a second name that comes back between the post-read checks', () => {
  it('is refused, the secret is never served', async () => {
    const secret = join(root, 'secret.txt')
    fs.writeFileSync(secret, 'TOP-SECRET-VALUE\n')
    const target = join(storeDir, 'custom-theme.css')
    const tmp = join(storeDir, 'swap.tmp')
    fs.linkSync(secret, target)
    // Ignore the lstat pre-check: the hook for the post-read check is armed by the open.
    hooks.afterOpen = () => {
      fs.writeFileSync(tmp, THEME)
      fs.renameSync(tmp, target)
      hooks.beforeLstat = () => {
        fs.linkSync(secret, tmp)
        fs.renameSync(tmp, target)
      }
    }
    const r = await getTheme()
    expect(hooks.beforeLstat).toBeUndefined()
    expect(r.body).not.toContain('TOP-SECRET')
    expect(r.status).toBe(404)
  })

  it('the same replay without the second swap serves nothing secret either (control)', async () => {
    const secret = join(root, 'secret.txt')
    fs.writeFileSync(secret, 'TOP-SECRET-VALUE\n')
    const target = join(storeDir, 'custom-theme.css')
    const tmp = join(storeDir, 'swap.tmp')
    fs.linkSync(secret, target)
    hooks.afterOpen = () => {
      fs.writeFileSync(tmp, THEME)
      fs.renameSync(tmp, target)
    }
    const r = await getTheme()
    expect(r.body).not.toContain('TOP-SECRET')
  })

  it('a plain theme file is still served through the same hooks', async () => {
    fs.writeFileSync(join(storeDir, 'custom-theme.css'), THEME)
    const r = await getTheme()
    expect(r.status).toBe(200)
    expect(r.body).toBe(THEME)
  })
})
