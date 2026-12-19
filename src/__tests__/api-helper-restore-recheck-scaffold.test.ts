import { apiHelperLaunchContext } from './helpers/api-helper-launch-context.js'
// PR 3497, review R1 of 2026-12-13 re-measured on the code: what the next scaffold pass does with a block the
// restore script put back when the owner edited it in between. The real ensureApiHelperSection, the real receipt
// module and the real script; synthetic data only (Refs #3486: no sockets, external services, or real credentials).
import { afterAll, describe, it, expect, vi } from 'vitest'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import type { ApiHelperLaunchContext } from '../web/api-helper-reference-access.js'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'api-helper-restore-recheck-')))
const repo = join(__dirname, '..', '..')
const begin = '<!-- BEGIN GENERATED: api-helper (auto-generated, do not edit by hand) -->'
const end = '<!-- END GENERATED: api-helper -->'
// The receipt's location, written here as a literal contract: the scaffold and the script must agree on it.
const storeReceipt = (file: string) => join(root, 'store', 'api-helper-restore', createHash('sha256').update(realpathSync(file)).digest('hex') + '.json')
afterAll(() => rmSync(root, { recursive: true, force: true }))
const state = {
  lang: 'hu' as 'hu' | 'en',
  excluded: new Set<string>(),
  strict: new Set<string>(),
}
mkdirSync(join(root, 'store'))
mkdirSync(join(root, 'scripts'))
// A COPY of the script, so that its store is join(root, 'store'), never the repository's.
copyFileSync(join(repo, 'scripts', 'api-helper-restore.cjs'), join(root, 'scripts', 'api-helper-restore.cjs'))
mkdirSync(join(root, 'templates', 'profiles'), { recursive: true })
writeFileSync(join(root, 'templates', 'profiles', 'strict.json'), JSON.stringify({
  id: 'strict', name: 'Strict', permissionMode: 'strict', filesystem: { allow: [], deny: [] },
}))
cpSync(join(repo, 'docs/rules'), join(root, 'docs/rules'), { recursive: true })
vi.mock('../config.js', () => ({
  PROJECT_ROOT: root, STORE_DIR: join(root, 'store'), MAIN_AGENT_ID: 'chief', BOT_NAME: 'Chief',
  OWNER_NAME: 'Owner', CHANNEL_PROVIDER: 'telegram', WEB_PORT: 3420, OWNER_DRIVE_FOLDER: '',
  DASHBOARD_PUBLIC_URL: '', AGENT_API_ORIGIN: '', APP_TZ: 'UTC',
}))
vi.mock('../web/agent-text-lang.js', () => ({ agentTextLang: () => state.lang }))
vi.mock('../settings-store.js', () => ({ getEffectiveSettingValue: (key: string) => key === 'CLAUDEMD_COMPACT' ? '0' : '' }))
vi.mock('../web/agent-config.js', () => ({
  agentDir: (name: string) => join(root, 'workers with spaces', name),
  agentConfigRoot: () => join(root, 'workers with spaces'),
  agentExcludesRootClaudeMd: (name: string) => state.excluded.has(name),
  listAgentNames: () => [], readAgentCapabilities: () => [],
}))
vi.mock('../web/agent-team.js', () => ({ resolveAgentSecurityProfile: (name: string) => state.strict.has(name) ? 'strict' : 'default' }))
const realScaffold = await import('../web/agent-scaffold.js')
const { generatedBlockBody, isInsertionOf } = await import('../web/generated-block-preserve.js')

const dirOf = (name: string) => (name === 'chief' ? root : join(root, 'workers with spaces', name))
const launchFor = (name: string): ApiHelperLaunchContext => apiHelperLaunchContext(root, dirOf(name))
const ensure = (name: string, launch?: ApiHelperLaunchContext) => realScaffold.ensureApiHelperSection(name, launch)
const completeOf = (name: string) => `\n${realScaffold.buildLegacyApiHelperBody(name)}\n`
const shortOf = (name: string, launch: ApiHelperLaunchContext) => `\n${realScaffold.buildApiHelperBody(name, launch)}\n`
const bodyOf = (text: string) => generatedBlockBody(text, 'api-helper')
const afterEnd = (text: string) => text.slice(text.indexOf(end) + end.length)
const restore = (file: string) => spawnSync(process.execPath, [join(root, 'scripts', 'api-helper-restore.cjs'), file], { encoding: 'utf8' })
const receiptOf = (receipt: string) => JSON.parse(readFileSync(receipt, 'utf8'))

function agent(name: string): { file: string; receipt: string } {
  mkdirSync(dirOf(name), { recursive: true })
  const file = join(dirOf(name), 'CLAUDE.md')
  writeFileSync(file, `# Synthetic ${name}\n\nOwner line of ${name}.\n`)
  return { file, receipt: storeReceipt(file) }
}

let rootBlockLang = ''
function rootWithBlock(lang: 'hu' | 'en'): void {
  if (rootBlockLang === lang) return
  agent('chief')
  ensure('chief', launchFor('chief'))
  rootBlockLang = lang
}

/** A line of the complete body that stands once in the restored file and is not a line of the shortened one. */
function lineToEdit(restored: string, name: string, launch: ApiHelperLaunchContext): string {
  const short = shortOf(name, launch)
  const line = completeOf(name).split('\n').find(l => l.trim() !== '' && !short.includes(l) && restored.split(l).length === 2)
  if (line === undefined) throw new Error('no line to edit')
  return line
}

type Kind = 'self-contained' | 'inherited'
function restoredBlock(kind: Kind, lang: 'hu' | 'en', label: string) {
  state.lang = lang
  const name = `recheck-${label}-${kind}-${lang}`
  if (kind === 'self-contained') state.excluded.add(name)
  else rootWithBlock(lang)
  const { file, receipt } = agent(name)
  const launch = launchFor(name)
  ensure(name)
  ensure(name, launch)
  expect(receiptOf(receipt)).toEqual({ version: 1, path: realpathSync(file), short: shortOf(name, launch), full: completeOf(name) })
  expect(restore(file).status).toBe(0)
  const restored = readFileSync(file, 'utf8')
  expect(bodyOf(restored)).toBe(completeOf(name))
  return { name, file, receipt, launch, restored }
}

describe('review R1: a restored block that the owner edited before the next scaffold pass', () => {
  for (const lang of ['hu', 'en'] as const) {
    for (const kind of ['self-contained', 'inherited'] as const) {
      it(`${lang} ${kind}: a line deleted: the next launch pass copies no line of the complete body after the END marker`, () => {
        const { name, file, launch, restored } = restoredBlock(kind, lang, 'deleted')
        const line = lineToEdit(restored, name, launch)
        writeFileSync(file, restored.replace(`${line}\n`, ''))
        expect(bodyOf(readFileSync(file, 'utf8'))).toBe(completeOf(name).replace(`${line}\n`, ''))

        ensure(name, launch)
        const once = readFileSync(file, 'utf8')
        expect(bodyOf(once)).toBe(shortOf(name, launch))
        expect(afterEnd(once)).toBe('\n')
        expect(once).toContain(`Owner line of ${name}.`)
      })

      it(`${lang} ${kind}: a line reworded: only the reworded line moves after the END marker`, () => {
        const { name, file, launch, restored } = restoredBlock(kind, lang, 'reworded')
        const line = lineToEdit(restored, name, launch)
        const reworded = `${line} (reworded by the owner)`
        writeFileSync(file, restored.replace(line, reworded))

        ensure(name, launch)
        const once = readFileSync(file, 'utf8')
        expect(bodyOf(once)).toBe(shortOf(name, launch))
        expect(afterEnd(once)).toBe(`\n\n${reworded}\n`)
        expect(once).toContain(`Owner line of ${name}.`)
      })

      it(`${lang} ${kind}: a line deleted and another written by hand: only the hand-written line moves after the END marker`, () => {
        const { name, file, launch, restored } = restoredBlock(kind, lang, 'replaced')
        const line = lineToEdit(restored, name, launch)
        const hand = 'HAND-WRITTEN RULE of the owner.'
        writeFileSync(file, restored.replace(line, hand))

        ensure(name, launch)
        const once = readFileSync(file, 'utf8')
        expect(bodyOf(once)).toBe(shortOf(name, launch))
        expect(afterEnd(once)).toBe(`\n\n${hand}\n`)
        expect(once).toContain(`Owner line of ${name}.`)
      })
    }
  }

  it('hu self-contained: control: a hand-written line equal to the shortened template\'s pointer line moves after END once, and a complete pass keeps it once', () => {
    const { name, file, launch, restored } = restoredBlock('self-contained', 'hu', 'pointer')
    const hand = shortOf(name, launch).split('\n').find(l => l.includes('docs/rules/api-helper'))!
    writeFileSync(file, restored.replace(end, `${hand}\n${end}`))

    ensure(name, launch)
    const once = readFileSync(file, 'utf8')
    expect(bodyOf(once)).toBe(shortOf(name, launch))
    expect(afterEnd(once)).toBe(`\n\n${hand}\n`)

    ensure(name)
    const complete = readFileSync(file, 'utf8')
    expect(bodyOf(complete)).toBe(completeOf(name))
    expect(afterEnd(complete)).toBe(`\n\n${hand}\n`)
  })

  it('hu: the receipt says "restored" after the restore and is fresh again after the next pass', () => {
    state.lang = 'hu'
    const name = 'recheck-flag'
    state.excluded.add(name)
    const { file, receipt } = agent(name)
    const launch = launchFor(name)
    ensure(name)
    ensure(name, launch)
    const fresh = { version: 1, path: realpathSync(file), short: shortOf(name, launch), full: completeOf(name) }
    expect(receiptOf(receipt)).toEqual(fresh)

    expect(restore(file).status).toBe(0)
    expect(receiptOf(receipt)).toEqual({ ...fresh, restored: true })

    ensure(name, launch)
    expect(bodyOf(readFileSync(file, 'utf8'))).toBe(shortOf(name, launch))
    expect(receiptOf(receipt)).toEqual(fresh)

    expect(restore(file).status).toBe(0)
    expect(receiptOf(receipt)).toEqual({ ...fresh, restored: true })
    ensure(name)
    expect(bodyOf(readFileSync(file, 'utf8'))).toBe(completeOf(name))
    expect(existsSync(receipt)).toBe(false)
  })

  it('hu to en self-contained: review R2: the language changes after the restore: the next launch pass copies no line of the old complete body after the END marker', () => {
    const { name, file } = restoredBlock('self-contained', 'hu', 'language')
    const completeHu = completeOf(name)
    state.lang = 'en'
    const launchEn = launchFor(name)
    expect(completeOf(name)).not.toBe(completeHu)

    ensure(name, launchEn)
    const once = readFileSync(file, 'utf8')
    expect(bodyOf(once)).toBe(shortOf(name, launchEn))
    expect(afterEnd(once)).toBe('\n')
    expect(once).toContain(`Owner line of ${name}.`)
  })

  it('hu self-contained: review R2: a stale "restored" mark (a pass wrote the shortened body back and its receipt rewrite did not reach the disk): a hand-written line moves after END once, and no line of the shortened body does', () => {
    const { name, file, receipt, launch } = restoredBlock('self-contained', 'hu', 'stale-mark')
    ensure(name, launch)
    const fresh = { version: 1, path: realpathSync(file), short: shortOf(name, launch), full: completeOf(name) }
    expect(receiptOf(receipt)).toEqual(fresh)
    expect(bodyOf(readFileSync(file, 'utf8'))).toBe(shortOf(name, launch))
    // The state after the failed rewrite: the file and the record hold the shortened body, the receipt still
    // carries the mark of the restore.
    writeFileSync(receipt, `${JSON.stringify({ ...fresh, restored: true })}\n`)
    const hand = 'HAND-WRITTEN RULE written after the stale mark.'
    writeFileSync(file, readFileSync(file, 'utf8').replace(end, `${hand}\n${end}`))

    ensure(name, launch)
    const once = readFileSync(file, 'utf8')
    expect(bodyOf(once)).toBe(shortOf(name, launch))
    expect(afterEnd(once)).toBe(`\n\n${hand}\n`)
    expect(once).toContain(`Owner line of ${name}.`)
  })

  it("canary: no template of the section's pass is a line-subsequence of another (the writer's rules rely on it)", () => {
    for (const lang of ['hu', 'en'] as const) {
      state.lang = lang
      const worker = `canary-${lang}`
      state.excluded.add(worker)
      const templates: Record<string, string> = {
        complete: `\n${realScaffold.buildLegacyApiHelperBody(worker)}\n`,
        shortened: `\n${realScaffold.buildApiHelperBody(worker, launchFor(worker))}\n`,
        inherited: `\n${realScaffold.buildApiHelperInheritedBody(worker)}\n`,
        'complete of the main agent': `\n${realScaffold.buildLegacyApiHelperBody('chief')}\n`,
        'shortened root': `\n${realScaffold.buildApiHelperBody('chief', launchFor('chief'))}\n`,
      }
      const names = Object.keys(templates)
      for (const a of names) {
        for (const b of names) {
          if (a !== b) expect(isInsertionOf(templates[a], templates[b]), `${lang}: ${b} inside ${a}`).toBe(false)
        }
      }
    }
  })
})
