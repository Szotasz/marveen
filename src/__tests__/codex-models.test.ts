import { afterAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  CODEX_MODELS_CACHE_FILE, CODEX_MODELS_CACHE_MAX_BYTES, CODEX_MODELS_MAX, codexModelChoice, codexModelList,
  installCodexHome, readCodexModelCache,
} from '../web/codex-models.js'

// CODEXMODELPICK1214: the Codex model list the agent forms offer, read from a Codex home's models_cache.json.
const root = mkdtempSync(join(resolve('.'), '.codex-models-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
let n = 0
function home(cache?: unknown): string {
  const dir = join(root, `h${n++}`)
  mkdirSync(dir)
  if (cache !== undefined) writeFileSync(join(dir, CODEX_MODELS_CACHE_FILE), typeof cache === 'string' ? cache : JSON.stringify(cache))
  return dir
}

// The shape Samu measured on codex-cli 0.172.0 (fields only; the values are made up).
const entry = (slug: string, extra: Record<string, unknown> = {}) => ({
  slug, display_name: slug.toUpperCase(), visibility: 'list', default_reasoning_level: 'medium',
  supported_reasoning_levels: [{ effort: 'low', description: 'fast' }, { effort: 'medium' }, { effort: 'high' }],
  base_instructions: 'long text the page never needs', ...extra,
})
const cache = (models: unknown[], extra: Record<string, unknown> = {}) => ({ fetched_at: '2026-12-14T16:49:00Z', etag: 'W/"x"', client_version: '0.172.0', models, ...extra })

describe('readCodexModelCache', () => {
  it('lists only the models the CLI lists, with slug, name, default and supported efforts', () => {
    const r = readCodexModelCache(home(cache([entry('gpt-a'), entry('gpt-hidden', { visibility: 'hide' }), entry('gpt-b', { default_reasoning_level: 'high' })])))
    expect(r).toEqual({
      fetchedAt: '2026-12-14T16:49:00Z',
      models: [
        { slug: 'gpt-a', name: 'GPT-A', defaultEffort: 'medium', efforts: ['low', 'medium', 'high'] },
        { slug: 'gpt-b', name: 'GPT-B', defaultEffort: 'high', efforts: ['low', 'medium', 'high'] },
      ],
    })
  })

  it('sends nothing else of the file: no instructions, etag, client version or unknown fields', () => {
    const r = readCodexModelCache(home(cache([entry('gpt-a', { account_email: 'someone@example.test', token: 'secret-value' })])))
    const text = JSON.stringify(r)
    for (const leak of ['long text', 'W/', '0.172.0', 'someone@', 'secret-value']) expect(text).not.toContain(leak)
    expect(Object.keys(r!.models[0]).sort()).toEqual(['defaultEffort', 'efforts', 'name', 'slug'])
  })

  it('takes efforts given as plain strings and drops efforts or slugs of a shape the launch would refuse', () => {
    const r = readCodexModelCache(home(cache([
      entry('ok', { supported_reasoning_levels: ['low', 'x y', { effort: '-bad' }, 'low', 'xhigh'], default_reasoning_level: 'x y' }),
      entry('bad slug'), entry('-dash'), entry('a'.repeat(65)), { visibility: 'list' }, 'text', null,
    ])))
    expect(r!.models).toEqual([{ slug: 'ok', name: 'OK', defaultEffort: null, efforts: ['low', 'xhigh'] }])
  })

  it('a default effort the model does not support is not offered as its default', () => {
    expect(codexModelChoice(entry('m', { default_reasoning_level: 'xhigh' }))!.defaultEffort).toBeNull()
  })

  it('a display name with control characters or too long falls back to the slug', () => {
    expect(codexModelChoice(entry('m', { display_name: 'a\nb' }))!.name).toBe('m')
    expect(codexModelChoice(entry('m', { display_name: 'x'.repeat(81) }))!.name).toBe('m')
    expect(codexModelChoice(entry('m', { display_name: 7 }))!.name).toBe('m')
  })

  it('a bare array of models is read too; duplicates and models past the cap are dropped', () => {
    const many = Array.from({ length: CODEX_MODELS_MAX + 5 }, (_, i) => entry(`m${i}`))
    const r = readCodexModelCache(home([entry('m0'), ...many]))
    expect(r!.models).toHaveLength(CODEX_MODELS_MAX)
    expect(r!.fetchedAt).toBeNull()
  })

  it('a fetched_at that is not a plain date string is not sent', () => {
    expect(readCodexModelCache(home(cache([entry('a')], { fetched_at: '<b>x</b>' })))!.fetchedAt).toBeNull()
  })

  it('no file, a directory, bad JSON, another shape, a link or an oversized file is "no list"', () => {
    expect(readCodexModelCache(home())).toBeNull()
    const dirHome = home()
    mkdirSync(join(dirHome, CODEX_MODELS_CACHE_FILE))
    expect(readCodexModelCache(dirHome)).toBeNull()
    expect(readCodexModelCache(home('{not json'))).toBeNull()
    expect(readCodexModelCache(home({ data: [] }))).toBeNull()
    const target = home(cache([entry('a')]))
    const linkHome = home()
    symlinkSync(join(target, CODEX_MODELS_CACHE_FILE), join(linkHome, CODEX_MODELS_CACHE_FILE))
    expect(readCodexModelCache(linkHome)).toBeNull()
    expect(readCodexModelCache(target)).not.toBeNull()
    const big = JSON.stringify(cache([entry('a')], { pad: 'x'.repeat(CODEX_MODELS_CACHE_MAX_BYTES) }))
    expect(readCodexModelCache(home(big))).toBeNull()
    expect(readCodexModelCache(join(root, 'no-such-home'))).toBeNull()
  })
})

describe('codexModelList: the source order Samu decided (98321)', () => {
  const agentList = cache([entry('agent-model')])
  const installList = cache([entry('install-model')])

  it('the agent\'s own home first', () => {
    const r = codexModelList(home(agentList), home(installList))
    expect(r.source).toBe('agent')
    expect(r.models.map((m) => m.slug)).toEqual(['agent-model'])
  })

  it('else the install\'s home: no agent home, an agent home without a cache, or one with no listed model', () => {
    for (const agentHome of [null, home(), home(cache([entry('h', { visibility: 'hide' })]))]) {
      const r = codexModelList(agentHome, home(installList))
      expect(r.source).toBe('install')
      expect(r.models.map((m) => m.slug)).toEqual(['install-model'])
    }
  })

  it('else no list', () => {
    expect(codexModelList(home(), home())).toEqual({ models: [], source: 'none', fetchedAt: null })
  })
})

describe('installCodexHome', () => {
  it('CODEX_HOME when it is an absolute path, else ~/.codex', () => {
    expect(installCodexHome({ CODEX_HOME: '/srv/codex' }, '/home/u')).toBe('/srv/codex')
    expect(installCodexHome({ CODEX_HOME: 'relative/codex' }, '/home/u')).toBe('/home/u/.codex')
    expect(installCodexHome({}, '/home/u')).toBe('/home/u/.codex')
  })
})

describe('the module opens no other file of a Codex home (Samu 98321)', () => {
  const src = readFileSync(join(resolve('.'), 'src/web/codex-models.ts'), 'utf8')
  const code = src.split('\n').filter((l) => !l.trimStart().startsWith('//') && !l.trimStart().startsWith('*') && !l.trimStart().startsWith('/**')).join('\n')

  it('the only file name in the code is models_cache.json', () => {
    expect(code.match(/['"`][^'"`\n]*\.json['"`]/g)).toEqual(["'models_cache.json'"])
    expect(code).not.toMatch(/auth/i)
  })

  it('every path it builds is the cache file or the default home, and it never lists a folder', () => {
    expect(code.match(/join\([^)]*\)/g)).toEqual(["join(home, '.codex')", 'join(home, CODEX_MODELS_CACHE_FILE)'])
    expect(code).not.toMatch(/readdir|readFileSync|createReadStream|opendir|glob/)
  })
})
