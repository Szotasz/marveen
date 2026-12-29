// Three small things on the dashboard.
// 1. The checkboxes of the operator and companion key sections (Security page) carried a class with no style, so seven
//    permissions ran together in one paragraph. Each has a line of its own now.
// 2. A refused external project path (Connectors page) was told in English on every install. The server names the reason
//    with a code, and the page says it in its own language.
// 3. The "Paths" panel of that page lives inside the connector list, and every load of the list wiped the list first: the
//    panel was there once, then gone (after Refresh, after adding a path, on coming back) until the page was reloaded.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

const tmp = mkdtempSync(join(tmpdir(), 'marveen-ext-path-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: tmp }))
mkdirSync(join(tmp, 'store'))
mkdirSync(join(tmp, 'project'))
writeFileSync(join(tmp, 'a-file'), '')

const { addExternalProjectPath } = await import('../web/dashboard-settings.js')
const web = (f: string) => readFileSync(join(import.meta.dirname, '..', '..', 'web', f), 'utf-8')
const CODES = ['path_not_absolute', 'path_not_found']

describe('a refused external project path', () => {
  it('carries the code of its reason', () => {
    expect(addExternalProjectPath('projects/mine')).toMatchObject({ code: 'path_not_absolute', error: 'Absolute path required' })
    expect(addExternalProjectPath('')).toMatchObject({ code: 'path_not_absolute' })
    expect(addExternalProjectPath(join(tmp, 'nowhere'))).toMatchObject({ code: 'path_not_found', error: 'Directory does not exist' })
    expect(addExternalProjectPath(join(tmp, 'a-file'))).toMatchObject({ code: 'path_not_found' })
  })

  it('an accepted one carries neither', () => {
    expect(addExternalProjectPath(join(tmp, 'project'))).toEqual({ paths: [join(tmp, 'project')] })
    expect(readFileSync(join(tmp, 'store', 'dashboard-settings.json'), 'utf-8')).toContain(join(tmp, 'project'))
  })

  it('the route sends the code along', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'web', 'routes', 'connectors.ts'), 'utf-8')
    const post = src.slice(src.indexOf('addExternalProjectPath(p)'))
    expect(post.split('\n')[1]).toContain('json(res, { error: result.error, code: result.code }, 400)')
  })

  it.each(['hu', 'en'])('both reasons have a text in %s', (lang) => {
    for (const c of CODES) expect(web(`lang/${lang}.js`)).toMatch(new RegExp(`'connectors\\.toast\\.${c}':\\s+'[^']{10,}'`))
  })
})

describe('the "Paths" panel of the Connectors page', () => {
  const app = web('app.js')
  /** The function that starts at `start`, up to its matching closing brace. */
  const block = (start: string): string => {
    const i = app.indexOf(start)
    let depth = 0
    for (let j = app.indexOf('{', i); i >= 0 && j < app.length; j++) {
      if (app[j] === '{') depth++
      else if (app[j] === '}' && --depth === 0) return app.slice(i, j + 1)
    }
    throw new Error(`not found: ${start}`)
  }
  type Node = { id?: string; parent: Node | null; children: Node[]; textContent: string; remove(): void; appendChild(n: Node): void; innerHTML: string } & Record<string, unknown>
  /** As much of an element as the list needs; writing innerHTML throws its children out, as in a browser. */
  const node = (id?: string): Node => ({
    id, parent: null, children: [], textContent: '', className: '', classList: { add: () => {} },
    addEventListener: () => {}, querySelector: () => null,
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null },
    appendChild(n) { n.remove(); n.parent = this; this.children.push(n) },
    set innerHTML(_: string) { for (const c of [...this.children]) c.remove() },
  })

  it('is there after every load of the list, the same one, and also right after a failed load, its paths loaded', async () => {
    // index.html has the panel below the list; the first load moves it in.
    const page = node()
    const grid = node('connectorGrid')
    const panel = node('externalPathsSection')
    page.appendChild(grid)
    page.appendChild(panel)
    const find = (n: Node, id: string): Node | null => (n.id === id ? n : n.children.map((c) => find(c, id)).find(Boolean) ?? null)
    let online = true
    const nothing = () => {}
    let pathLoads = 0
    const loadPaths = () => { pathLoads++ }
    const load = new Function('connectorGrid', 'connectorStats', 'externalPathsPanel', 'document', 'fetch', 't', 'tHtml', 'escapeHtml', 'BUILTIN_MCPS', 'console',
      'loadExternalPaths', 'loadGitHubRepos', 'loadOssInventory', 'loadVault', 'openBuiltinDetail', 'openConnectorDetail',
      `let connectors = [], connectorCacheWarming = true, connectorCacheError = ''\n${block('async function loadConnectors(')}\n${block('function renderConnectors(')}\nreturn loadConnectors`)(
      grid, node(), panel, { getElementById: (id: string) => find(page, id), createElement: () => node() },
      async (url: string) => {
        if (!online) throw new Error('offline')
        return { ok: true, json: async () => (url.endsWith('/status') ? { cacheLastRefreshed: 1 } : [{ name: 'a', scope: 'global', type: 'local', status: 'connected' }]) }
      },
      (k: string) => k, (k: string) => k, (x: string) => x, [{ name: 'b', label: 'B', desc: '' }], { error: nothing },
      loadPaths, nothing, nothing, nothing, nothing, nothing,
    ) as () => Promise<void>
    for (const round of ['first', 'second', 'third']) {
      await load()
      expect(find(grid, 'externalPathsSection'), round).toBe(panel)
    }
    online = false
    pathLoads = 0
    await load()
    // A failed list must not take the panel with it: adding a folder has nothing to do with listing the connectors.
    expect(find(grid, 'externalPathsSection'), 'after a failed load').toBe(panel)
    expect(pathLoads, 'its own list is loaded on its own').toBe(1)
    online = true
    await load()
    expect(find(grid, 'externalPathsSection')).toBe(panel)
  })

  it('the reference is taken from the page itself', () => {
    expect(app).toContain("const externalPathsPanel = document.getElementById('externalPathsSection')")
  })
})

describe('the checkboxes of the Security page', () => {
  it('stand one under the other, the text beside its box', () => {
    const rule = /\.auth-operator-switch \{([^}]*)\}/.exec(web('style.css'))?.[1] ?? ''
    expect(rule).toMatch(/display:\s*flex/)
    expect(rule).toMatch(/gap:/)
    expect(web('app.js').split('class="auth-operator-switch"').length - 1).toBe(5)
  })
})
