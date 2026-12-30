// CUSTOMTHEMERACE1204: the custom theme's marker is checked on the bytes that are sent. The fs hooks put the
// worst case of the swap in place without timing: the descriptor is on another file, that file has one name, the
// path check is told the path still names it, and the path itself already holds a valid theme. A check that read
// the path a second time would accept that theme and send the other file.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const swap = vi.hoisted(() => ({ target: '', away: '', theme: '', done: false }))
vi.mock('node:fs', async (orig) => {
  const fs = await orig<typeof import('node:fs')>()
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const fd = fs.openSync(...args)
      if (swap.target && !swap.done && args[0] === swap.target) {
        swap.done = true
        fs.renameSync(swap.target, swap.away)
        fs.writeFileSync(swap.target, swap.theme)
      }
      return fd
    },
    lstatSync: ((path: string, ...rest: []) =>
      fs.lstatSync(swap.done && path === swap.target ? swap.away : path, ...rest)) as unknown as typeof fs.lstatSync,
  }
})
vi.mock('../config.js', async (orig) => ({
  ...(await orig<typeof import('../config.js')>()), DASHBOARD_CUSTOM_THEME: true,
}))

const SECRET = 'TOP-SECRET-VALUE\n'
let root: string
let webDir: string
let storeDir: string
let themePath: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'custom-theme-content-'))
  webDir = join(root, 'web')
  storeDir = join(root, 'store')
  themePath = join(storeDir, 'custom-theme.css')
  mkdirSync(webDir)
  mkdirSync(storeDir)
  writeFileSync(join(webDir, 'index.html'), '<link rel="stylesheet" href="/style.css">')
  // A fresh module per test: the warning is sent once per process.
  vi.resetModules()
})

afterEach(() => {
  Object.assign(swap, { target: '', away: '', theme: '', done: false })
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

async function load() {
  const { tryHandleStatic, CUSTOM_THEME_MARKER } = await import('../web/routes/static.js')
  const { logger } = await import('../logger.js')
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
  const get = async (path: string) => {
    const out = { status: 0, body: '' }
    const res: any = {
      writeHead(code: number) { out.status = code; return res },
      end(b?: string | Buffer) { out.body = b === undefined ? '' : String(b); return res },
    }
    await tryHandleStatic({ req: { headers: {} }, res, path, method: 'GET', url: new URL(`http://x${path}`) } as any, webDir, storeDir)
    return out
  }
  return { get, warn, theme: `${CUSTOM_THEME_MARKER}\n[data-theme="custom"] { --bg: #000000; }\n` }
}

describe('the file behind the descriptor is not the theme, every path and link check passes', () => {
  it.each(['/custom-theme.css', '/'])('%s does not give it out', async (path) => {
    const { get, theme } = await load()
    writeFileSync(themePath, SECRET)
    Object.assign(swap, { target: themePath, away: join(root, 'secret.txt'), theme })
    const r = await get(path)
    expect(swap.done).toBe(true)
    expect(r.body).not.toContain('TOP-SECRET')
    if (path === '/') expect(r.body).not.toContain('custom-theme')
    else expect(r).toEqual({ status: 404, body: '' })
  })
})

describe('the log says why a theme is ignored', () => {
  it('once per process, with the path and the reason, nothing from the file', async () => {
    const { get, warn } = await load()
    writeFileSync(themePath, SECRET)
    await get('/')
    await get('/custom-theme.css')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toEqual({ path: themePath, reason: 'no-marker' })
    expect(String(warn.mock.calls[0][1])).toMatch(/very first byte.*BOM/)
    expect(JSON.stringify(warn.mock.calls)).not.toContain('TOP-SECRET')
  })

  it('a missing file and a valid theme say nothing', async () => {
    const { get, warn, theme } = await load()
    expect((await get('/custom-theme.css')).status).toBe(404)
    writeFileSync(themePath, theme)
    expect(await get('/custom-theme.css')).toEqual({ status: 200, body: theme })
    expect(warn).not.toHaveBeenCalled()
  })
})
