// BUMBLEBEESEED1226: the bumblebee threat-intel catalogs ship in the seed directory and the weekly task refreshes
// from there. The task used to clone the upstream repository itself; on a fresh install the gates deny that (a
// clone, then a cp whose destination is a variable), so such an install kept scanning with the six catalogs it was
// seeded with. These tests pin:
//   1. the seed directory holds exactly the catalogs of the pinned upstream commit, byte for byte, as plain data
//      (regular, non-executable files; valid JSON of the catalog schema; strings and lists of strings only),
//   2. the task text (hu and en) refreshes from the seed directory, never clones, pulls or deletes,
//   3. the refresh line and the control's last line pass the db-write-gate and the download-exec-gate as the main
//      agent, and the old clone block is denied (the reason for the change).
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
// @ts-expect-error -- plain .mjs hook script, no types
import { decide } from '../../scripts/hooks/download-exec-gate.mjs'
import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const ROOT = join(__dirname, '..', '..')
const SEED_REL = 'seed-scheduled-tasks/bumblebee-hygiene-scan/threat-intel'
const SEED_DIR = join(ROOT, ...SEED_REL.split('/'))

// github.com/perplexityai/bumblebee, directory threat_intel/, at this commit (fetched 2026-12-26).
export const UPSTREAM_COMMIT = 'd8c4986d6818dfd53b9a5c79842c6108ad15e745'
const PINNED: Record<string, string> = {
  'agent-framework-2026-11-17.json': '840d1706f6fcf57862e06012df02a22c414cbeced92052262bfbcc166264aae1',
  'antv-mini-shai-hulud.json': '5ed0483ac2070990610c0d7c02c97f67891f78558d7509b15bfd7694fc30d53d',
  'bee-js-2026-11-09.json': 'f5d76188d0d6b08aaf3e69bdfddecd8b6f17c6d5b9b3aca5ee8a625e22f7e828',
  'gemstuffer.json': 'a79ee4267a7d6824f56ab5386bfdb93e66f722d9802497d86f77e6003f593498',
  'glassworm.json': 'ab303a97d8bab782b4817bafce29e5e9bdb3933b35bcf5a4f2002059081c46ea',
  'laravel-lang-2026-05-23.json': '9c081bb619ebec5557ab152a91d4b8aff896ae2b602127cb98f72693a0f315b4',
  'litellm-2026-10-21.json': '3714710930feb1ec2a1694f61f7758b0e6b83f5a4464a98c2042b59a866eafb4',
  'mastra-2026-06-17.json': '38f77a312638b6082a1a3c36fa529515cff27ae83b82b374581a05c34ab1c90e',
  'memtensor-2026-09-23.json': '2e1f3110f93b0ddc69ac1899d195240149230e3e02f25afea39e30675384e65d',
  'mini-shai-hulud-leoplatform-2026-06-24.json': 'fd9c8bd77dc6f076d6d0db46e9fcbd0d40063d3e5d533e441048dfbc1df3f208',
  'mini-shai-hulud-redhat-cloud-services.json': '04605463588e26a8f27806c2ef151d6dc8cf5be69ac6d0d808840981341e444d',
  'mini-shai-hulud.json': 'd645035445ebf52d4d0a235ace2a201b13e3104a8c0ba2bd7864ecb8f57cae12',
  'node-ipc-credential-stealer.json': 'ee717e8c8f370e1939f6f18b9e4b674349f4c504adc89309e69209fa5afedcbb',
  'nx-console-vscode-2026-05-18.json': '786cbc07e0bdfa9fcfb643bc9a1d487d6780f4a735581320fc6f392b245454d2',
  'openapi-react-query-codegen-2026-08-28.json': '39b78b003d1dab27495f006713a93e5f3dc16cd40ef1c901a4d18780182e65fb',
  'shopsprint-decimal-typosquat.json': 'd846339914ad17a4af1a3b3cc76e5a8d57debacd7073097ed6e90f69591e4e13',
  'strutil-core-2026-11-06.json': 'e01dca3525a346db60c25677d426388ce1687b8a388740dcd31f2d91071a6d09',
  'tensorlake-2026-10-08.json': 'cb61e3154eecc36305edd790021637cb4ab5df544f931a9fdfbd3515a5978867',
  'trapdoor-crypto-stealer.json': '4db001a70ecaa862f2f293ea96a0065b4ef77aa138afd176f03a2b8e6e9b9fef',
  'zotero-mcp-server-2026-12-10.json': '3ef0f1ed57dc5453966bddbd10f36b9838249ba7f9fa85d9934fc38ca0ea3f1f',
}

const ENTRY_STRINGS = ['id', 'name', 'ecosystem', 'package', 'severity', 'source']
const isString = (v: unknown): v is string => typeof v === 'string'
const isStringList = (v: unknown): boolean => Array.isArray(v) && v.every(isString)
// A field of an entry beside the known ones is a string, a list of strings, or one object of such values.
const isNote = (v: unknown): boolean =>
  isString(v) || isStringList(v) ||
  (v !== null && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((x) => isString(x) || isStringList(x)))
// A top-level `_` note is analyst context the scanner does not read (upstream nests it: glassworm.json has an object
// in `_indicators`, trapdoor-crypto-stealer.json a list of objects in `_cargo_packages`). Objects and lists may nest
// up to NOTE_DEPTH levels, and every leaf is a string. -> what is wrong with it, or null.
const NOTE_DEPTH = 6
const noteProblem = (v: unknown, depth = 0): string | null => {
  if (isString(v)) return null
  if (v === null || typeof v !== 'object') return `holds a ${v === null ? 'null' : typeof v}`
  if (depth >= NOTE_DEPTH) return `nests deeper than ${NOTE_DEPTH} levels`
  for (const x of Array.isArray(v) ? v : Object.values(v)) {
    const problem = noteProblem(x, depth + 1)
    if (problem !== null) return problem
  }
  return null
}

/** Everything wrong with one catalog directory, as readable lines; empty when the directory is plain catalog data. */
export function catalogProblems(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name)
    const st = lstatSync(p)
    if (!name.endsWith('.json')) { out.push(`${name}: not a .json file`); continue }
    if (!st.isFile()) { out.push(`${name}: not a regular file`); continue }
    if ((st.mode & 0o111) !== 0) out.push(`${name}: executable bit set`)
    const raw = readFileSync(p)
    if (raw.includes(0)) { out.push(`${name}: binary content`); continue }
    let doc: unknown
    try { doc = JSON.parse(raw.toString('utf-8')) } catch { out.push(`${name}: not valid JSON`); continue }
    if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) { out.push(`${name}: not a JSON object`); continue }
    const top = doc as Record<string, unknown>
    if (!isString(top.schema_version) || !/^\d+\.\d+\.\d+$/.test(top.schema_version)) out.push(`${name}: schema_version`)
    for (const [k, v] of Object.entries(top)) {
      if (k === 'schema_version' || k === 'entries') continue
      if (!k.startsWith('_')) out.push(`${name}: unknown top-level key ${k}`)
      else if (noteProblem(v) !== null) out.push(`${name}: ${k} is not plain text data (${noteProblem(v)})`)
    }
    if (!Array.isArray(top.entries) || top.entries.length === 0) { out.push(`${name}: entries missing or empty`); continue }
    top.entries.forEach((e: unknown, i: number) => {
      if (e === null || typeof e !== 'object' || Array.isArray(e)) { out.push(`${name}: entry ${i} is not an object`); return }
      const entry = e as Record<string, unknown>
      for (const k of ENTRY_STRINGS) if (!isString(entry[k]) || entry[k] === '') out.push(`${name}: entry ${i} ${k}`)
      if (!isStringList(entry.versions)) out.push(`${name}: entry ${i} versions`)
      for (const [k, v] of Object.entries(entry)) {
        if (ENTRY_STRINGS.includes(k) || k === 'versions') continue
        if (!isNote(v)) out.push(`${name}: entry ${i} ${k} is not plain text data`)
      }
    })
  }
  return out
}

const sha256 = (p: string): string => createHash('sha256').update(readFileSync(p)).digest('hex')

describe('the seeded bumblebee catalogs are the pinned upstream files, as plain data (BUMBLEBEESEED1226)', () => {
  it('the seed directory holds exactly the pinned files, byte for byte', () => {
    expect(readdirSync(SEED_DIR).sort()).toEqual(Object.keys(PINNED).sort())
    for (const [name, digest] of Object.entries(PINNED)) expect(sha256(join(SEED_DIR, name)), name).toBe(digest)
  })

  it('every seeded catalog is a regular, non-executable JSON file of the catalog schema', () => {
    expect(catalogProblems(SEED_DIR)).toEqual([])
  })

  it('ATTRIBUTIONS.md names the pinned commit', () => {
    expect(readFileSync(join(ROOT, 'ATTRIBUTIONS.md'), 'utf-8')).toContain(UPSTREAM_COMMIT)
  })

  describe('the check itself catches what it must (controls on a temp directory)', () => {
    let dir: string
    const good = { schema_version: '0.2.0', _comment: 'c', _indicators: { a: 'x', b: ['y'] }, entries: [
      { id: 'i', name: 'n', ecosystem: 'npm', package: 'p', versions: ['1.0.0'], severity: 'low', source: 's', references: ['r'] }] }
    const put = (name: string, value: unknown) => writeFileSync(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value))
    beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'bb-seed-')) })
    afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

    it('a well-formed catalog has no problem, with nested notes too', () => {
      put('good.json', good)
      put('notes.json', { ...good, _indicators: { a: 'x', keys: { k: 'v', more: { deeper: ['y'] } } }, _other: { _comment: 'c', packages: [{ package: 'p', versions: ['1.0.0'] }] } })
      expect(catalogProblems(dir)).toEqual([])
      rmSync(join(dir, 'notes.json'))
    })

    const nest = (levels: number): unknown => (levels === 0 ? 'x' : { n: nest(levels - 1) })

    it.each([
      ['broken.json', '{"schema_version": "0.2.0", "entries": [', 'not valid JSON'],
      ['script.sh', '#!/bin/sh\necho x\n', 'not a .json file'],
      ['empty.json', { schema_version: '0.2.0', entries: [] }, 'entries missing or empty'],
      ['nokey.json', { ...good, run: 'x' }, 'unknown top-level key run'],
      ['nested.json', { ...good, entries: [{ ...good.entries[0], hook: { cmd: { deep: 'x' } } }] }, 'entry 0 hook is not plain text data'],
      ['entrylist.json', { ...good, entries: [{ ...good.entries[0], hook: [{ cmd: 'x' }] }] }, 'entry 0 hook is not plain text data'],
      ['notenumber.json', { ...good, _indicators: { a: { b: [{ c: 5 }] } } }, '_indicators is not plain text data (holds a number)'],
      ['notebool.json', { ...good, _x: { a: ['y', true] } }, '_x is not plain text data (holds a boolean)'],
      ['notenull.json', { ...good, _x: { a: { b: null } } }, '_x is not plain text data (holds a null)'],
      ['topnumber.json', { ...good, _count: 3 }, '_count is not plain text data (holds a number)'],
      ['notedeep.json', { ...good, _x: nest(7) }, '_x is not plain text data (nests deeper than 6 levels)'],
      ['nopkg.json', { ...good, entries: [{ ...good.entries[0], package: 5 }] }, 'entry 0 package'],
      ['versions.json', { ...good, entries: [{ ...good.entries[0], versions: [1] }] }, 'entry 0 versions'],
    ])('%s is reported', (name, value, problem) => {
      put(name, value)
      expect(catalogProblems(dir).filter((l) => l.startsWith(`${name}: `))).toEqual([`${name}: ${problem}`])
      rmSync(join(dir, name))
    })

    it('an executable catalog file is reported', () => {
      put('exec.json', good)
      chmodSync(join(dir, 'exec.json'), 0o755)
      expect(catalogProblems(dir)).toContain('exec.json: executable bit set')
      rmSync(join(dir, 'exec.json'))
    })
  })
})

describe('the bumblebee task refreshes from the seed directory, without a clone or a delete (BUMBLEBEESEED1226)', () => {
  const TEXTS = {
    hu: readFileSync(join(ROOT, 'seed-scheduled-tasks', 'bumblebee-hygiene-scan', 'SKILL.md'), 'utf-8'),
    en: readFileSync(join(ROOT, 'i18n', 'en', 'seed-scheduled-tasks', 'bumblebee-hygiene-scan', 'SKILL.md'), 'utf-8'),
  }
  const shellBlocks = (src: string): string[] => [...src.matchAll(/```(?:bash|sh|shell)\n([\s\S]*?)```/g)].map((m) => m[1])
  const REFRESH = `cp -R "{{INSTALL_DIR}}/${SEED_REL}/." ~/.claude/tools/bumblebee-threat-intel/`
  const CONTROL_END = `printf '%s\\n' '{"entries": []}' > /tmp/bb-synth/synthetic.json`
  const OLD_REFRESH = [
    'BB_CATALOG="$HOME/.claude/tools/bumblebee-threat-intel"',
    'cd /tmp && rm -rf bb-ti-update',
    'git clone -q --depth 1 https://github.com/perplexityai/bumblebee.git bb-ti-update 2>/dev/null',
    'cp bb-ti-update/threat_intel/*.json "$BB_CATALOG/"',
    'rm -rf bb-ti-update',
  ].join('\n')

  let base: string
  let root: string
  let home: string
  let savedHome: string | undefined
  beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'bb-gate-')))
    root = join(base, 'Install')
    home = join(base, 'home')
    for (const d of [join(root, 'store'), join(root, 'scripts'), join(root, ...SEED_REL.split('/')), join(home, '.claude', 'tools', 'bumblebee-threat-intel')]) mkdirSync(d, { recursive: true })
    writeFileSync(join(root, 'CLAUDE.md'), 'x')
    savedHome = process.env.HOME
    process.env.HOME = home
  })
  afterAll(() => {
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    rmSync(base, { recursive: true, force: true })
  })
  const dbGate = (command: string) => gateDecision('Bash', { command }, { root, cwd: root, subAgent: false, projectDir: root, configDir: null })
  const downloadGate = (command: string) =>
    decide(command, root, { home, allowed: { owners: new Set(['szotasz']), npm: new Set<string>(), pip: new Set<string>() }, ledger: [] })

  for (const [lang, text] of Object.entries(TEXTS)) {
    it(`${lang}: no shell block clones, pulls or deletes a tree; the refresh and the control's last line are there`, () => {
      const blocks = shellBlocks(text)
      expect(blocks.length).toBeGreaterThanOrEqual(5)
      const joined = blocks.join('\n')
      expect(joined).not.toMatch(/git\s+(clone|pull)/)
      expect(joined).not.toMatch(/rm\s+-[a-zA-Z]*r/)
      expect(blocks.some((b) => b.trim() === REFRESH)).toBe(true)
      expect(joined).toContain(CONTROL_END)
    })
  }

  it('the refresh line and the control\'s last line pass both gates as the main agent; the old clone block is denied', () => {
    for (const line of [REFRESH.replaceAll('{{INSTALL_DIR}}', root), CONTROL_END]) {
      expect(dbGate(line), line).toEqual({ deny: false })
      expect(downloadGate(line).allow, line).toBe(true)
    }
    expect(downloadGate(OLD_REFRESH).allow).toBe(false)
  })
})
