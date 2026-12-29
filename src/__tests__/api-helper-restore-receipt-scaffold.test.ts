import { apiHelperLaunchContext } from './helpers/api-helper-launch-context.js'
// PR 3497: the scaffold writes the receipt the launch fallback (scripts/api-helper-restore.cjs) restores
// from. The real ensureApiHelperSection, the real receipt module and the real script; synthetic data
// only (Refs #3486: no sockets, external services, or real credentials).
import { afterAll, describe, it, expect, vi } from 'vitest'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import type { ApiHelperLaunchContext } from '../web/api-helper-reference-access.js'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'api-helper-receipt-scaffold-')))
const repo = join(__dirname, '..', '..')
const begin = '<!-- BEGIN GENERATED: api-helper (auto-generated, do not edit by hand) -->'
const end = '<!-- END GENERATED: api-helper -->'
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const blockRe = new RegExp(`${escapeRe(begin)}[\\s\\S]*?${escapeRe(end)}`)
// The receipt's location, written here as a literal contract: the scaffold and the script must agree on it.
const receiptOf = (file: string) => join(root, 'store', 'api-helper-restore', createHash('sha256').update(realpathSync(file)).digest('hex') + '.json')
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
// A strict profile: an agent that gets it loses the api-helper block.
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
const { generatedBlockBody } = await import('../web/generated-block-preserve.js')

const dirOf = (name: string) => (name === 'chief' ? root : join(root, 'workers with spaces', name))
const launchFor = (name: string): ApiHelperLaunchContext => apiHelperLaunchContext(root, dirOf(name))
/** The scaffold's pass: without launch facts it is the start-time call (the complete body), with them the
 * preflight's call (the shortened body, once access is proven). */
const ensure = (name: string, launch?: ApiHelperLaunchContext) => realScaffold.ensureApiHelperSection(name, launch)
const completeOf = (name: string) => `\n${realScaffold.buildLegacyApiHelperBody(name)}\n`
const shortOf = (name: string, launch: ApiHelperLaunchContext) => `\n${realScaffold.buildApiHelperBody(name, launch)}\n`
const bodyOf = (text: string) => generatedBlockBody(text, 'api-helper')
const afterEnd = (text: string) => text.slice(text.indexOf(end) + end.length)
const restore = (file: string) => spawnSync(process.execPath, [join(root, 'scripts', 'api-helper-restore.cjs'), file], { encoding: 'utf8' })

function agent(name: string): { file: string; receipt: string } {
  mkdirSync(dirOf(name), { recursive: true })
  const file = join(dirOf(name), 'CLAUDE.md')
  writeFileSync(file, `# Synthetic ${name}\n\nOwner line of ${name}.\n`)
  return { file, receipt: receiptOf(file) }
}

let rootBlockLang = ''
/** The root CLAUDE.md carries the current root block in `lang`: sub-agents may then inherit it. */
function rootWithBlock(lang: 'hu' | 'en'): void {
  if (rootBlockLang === lang) return
  agent('chief')
  ensure('chief', launchFor('chief'))
  rootBlockLang = lang
}

describe('the scaffold writes the receipt of the launch fallback', () => {
  for (const lang of ['hu', 'en'] as const) {
    it(`${lang}: the start-time pass leaves the complete body and no receipt; a proven launch pass leaves the receipt of the shortened body; the start-time pass removes it`, () => {
      state.lang = lang
      const name = `receipt-${lang}`
      state.excluded.add(name)
      const { file, receipt } = agent(name)

      ensure(name)
      expect(bodyOf(readFileSync(file, 'utf8'))).toBe(completeOf(name))
      expect(existsSync(receipt)).toBe(false)

      const launch = launchFor(name)
      ensure(name, launch)
      const short = shortOf(name, launch)
      expect(short).not.toBe(completeOf(name))
      expect(short).toContain(`docs/rules/api-helper.${lang}.md`)
      expect(bodyOf(readFileSync(file, 'utf8'))).toBe(short)
      expect(JSON.parse(readFileSync(receipt, 'utf8'))).toEqual({ version: 1, path: realpathSync(file), short, full: completeOf(name) })
      expect(statSync(receipt).mode & 0o777).toBe(0o600)

      ensure(name)
      expect(bodyOf(readFileSync(file, 'utf8'))).toBe(completeOf(name))
      expect(existsSync(receipt)).toBe(false)
    })

    it(`${lang}: B: complete, shortened, complete again through a launch pass without evidence: the restore script exits 0 and leaves the complete file as it is`, () => {
      state.lang = lang
      const name = `again-${lang}`
      state.excluded.add(name)
      const { file, receipt } = agent(name)
      ensure(name)
      ensure(name, launchFor(name))
      expect(existsSync(receipt)).toBe(true)

      ensure(name, { ...launchFor(name), policySettings: undefined })
      expect(bodyOf(readFileSync(file, 'utf8'))).toBe(completeOf(name))
      expect(existsSync(receipt)).toBe(false)
      const complete = readFileSync(file, 'utf8')

      const result = restore(file)
      expect(result.status).toBe(0)
      expect(readFileSync(file, 'utf8')).toBe(complete)
    })

    for (const kind of ['self-contained', 'inherited'] as const) {
      it(`${lang} ${kind}: C: a shortened file put back by the script gets the complete body with the owner's text around it, and the next launch pass gives the plain shortened file again`, () => {
        state.lang = lang
        const name = `round-trip-${kind}-${lang}`
        if (kind === 'self-contained') state.excluded.add(name)
        else rootWithBlock(lang)
        const { file, receipt } = agent(name)
        const launch = launchFor(name)

        ensure(name)
        const complete = readFileSync(file, 'utf8')
        expect(complete).toContain(`Owner line of ${name}.`)
        expect(bodyOf(complete)).toBe(completeOf(name))
        ensure(name, launch)
        const short = shortOf(name, launch)
        if (kind === 'inherited') expect(short).toBe(`\n${realScaffold.buildApiHelperInheritedBody(name)}\n`)
        else {
          expect(short).toContain(`docs/rules/api-helper.${lang}.md`)
          expect(short).not.toBe(`\n${realScaffold.buildApiHelperInheritedBody(name)}\n`)
        }
        const shortened = readFileSync(file, 'utf8')
        expect(bodyOf(shortened)).toBe(short)
        expect(existsSync(receipt)).toBe(true)

        const result = restore(file)
        expect(result.status).toBe(0)
        expect(result.stderr).toContain('was put back from the receipt')
        expect(readFileSync(file, 'utf8')).toBe(complete)
        // The file now holds the complete body: a second run changes nothing.
        expect(restore(file).status).toBe(0)
        expect(readFileSync(file, 'utf8')).toBe(complete)

        ensure(name, launch)
        const again = readFileSync(file, 'utf8')
        // Built from the complete text, not from the first shortening: the owner's text with the short block.
        expect(again).toBe(complete.replace(blockRe, `${begin}\n${realScaffold.buildApiHelperBody(name, launch)}\n${end}`))
        expect(again).toBe(shortened)
        expect(bodyOf(again)).toBe(short)
        expect(afterEnd(again)).toBe('\n')
      })
    }

    for (const kind of ['self-contained', 'inherited'] as const) {
      it(`${lang} ${kind}: C with a hand-written line inside the restored block: the next launch pass moves that one line after the END marker and nothing else of the complete body`, () => {
        state.lang = lang
        const name = `hand-line-${kind}-${lang}`
        if (kind === 'self-contained') state.excluded.add(name)
        else rootWithBlock(lang)
        const { file } = agent(name)
        const launch = launchFor(name)
        ensure(name, launchFor(name))
        expect(restore(file).status).toBe(0)
        const restored = readFileSync(file, 'utf8')
        expect(bodyOf(restored)).toBe(completeOf(name))
        const hand = `Hand-written rule of ${name}.`
        writeFileSync(file, restored.replace(end, `${hand}\n${end}`))
        expect(bodyOf(readFileSync(file, 'utf8'))).toBe(`${completeOf(name)}${hand}\n`)

        ensure(name, launch)
        const once = readFileSync(file, 'utf8')
        expect(bodyOf(once)).toBe(shortOf(name, launch))
        expect(afterEnd(once)).toContain(hand)
        expect(once.split(hand)).toHaveLength(2)
        // No line of the complete inline guidance is copied out after the block.
        expect(afterEnd(once)).not.toContain('memory-list')
        expect(once).not.toContain(completeOf(name).trim())
        expect(once).toContain(`Owner line of ${name}.`)

        ensure(name, launch)
        expect(readFileSync(file, 'utf8')).toBe(once)
      })
    }
  }

  for (const lang of ['hu', 'en'] as const) {
    it(`${lang}: the main agent: the receipt lands in the store for the root CLAUDE.md, and the script restores that file`, () => {
      state.lang = lang
      rootBlockLang = ''
      const { file, receipt } = agent('chief')
      const launch = launchFor('chief')
      ensure('chief')
      expect(bodyOf(readFileSync(file, 'utf8'))).toBe(completeOf('chief'))
      expect(existsSync(receipt)).toBe(false)

      ensure('chief', launch)
      const short = shortOf('chief', launch)
      expect(short).toContain('MAIN_AGENT = `chief`')
      expect(short).not.toBe(completeOf('chief'))
      const shortened = readFileSync(file, 'utf8')
      expect(bodyOf(shortened)).toBe(short)
      expect(receipt).toBe(receiptOf(join(root, 'CLAUDE.md')))
      expect(JSON.parse(readFileSync(receipt, 'utf8'))).toEqual({ version: 1, path: realpathSync(file), short, full: completeOf('chief') })

      expect(restore(file).status).toBe(0)
      expect(bodyOf(readFileSync(file, 'utf8'))).toBe(completeOf('chief'))
      expect(readFileSync(file, 'utf8')).toContain('# Synthetic chief')

      ensure('chief', launch)
      expect(readFileSync(file, 'utf8')).toBe(shortened)
      ensure('chief')
      expect(bodyOf(readFileSync(file, 'utf8'))).toBe(completeOf('chief'))
      expect(existsSync(receipt)).toBe(false)
      rootBlockLang = ''
    })

    it(`${lang}: the main agent: a hand-written line inside the restored root block moves after the END marker once`, () => {
      state.lang = lang
      rootBlockLang = ''
      const { file } = agent('chief')
      const launch = launchFor('chief')
      ensure('chief', launch)
      expect(restore(file).status).toBe(0)
      const hand = 'Hand-written rule of the main agent.'
      writeFileSync(file, readFileSync(file, 'utf8').replace(end, `${hand}\n${end}`))

      ensure('chief', launch)
      const once = readFileSync(file, 'utf8')
      expect(bodyOf(once)).toBe(shortOf('chief', launch))
      expect(afterEnd(once)).toContain(hand)
      expect(once.split(hand)).toHaveLength(2)
      expect(afterEnd(once)).not.toContain('memory-list')
      expect(once).toContain('# Synthetic chief')
      ensure('chief', launch)
      expect(readFileSync(file, 'utf8')).toBe(once)
      rootBlockLang = ''
    })
  }

  it('a profile change that removes the block removes the receipt with it', () => {
    state.lang = 'hu'
    const name = 'goes-strict'
    state.excluded.add(name)
    const { file, receipt } = agent(name)
    ensure(name, launchFor(name))
    expect(existsSync(receipt)).toBe(true)

    state.strict.add(name)
    try {
      ensure(name)
      expect(bodyOf(readFileSync(file, 'utf8'))).toBeNull()
      expect(existsSync(receipt)).toBe(false)
      const removed = readFileSync(file, 'utf8')
      expect(removed).toContain(`Owner line of ${name}.`)
      expect(restore(file).status).toBe(0)
      expect(readFileSync(file, 'utf8')).toBe(removed)
    } finally {
      state.strict.delete(name)
    }
  })
})
