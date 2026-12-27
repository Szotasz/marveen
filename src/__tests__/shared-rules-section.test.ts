// CLAUDEMD_SHARED_RULES (opt-in, default off): the operator's SHARED_RULES.md in place of the generated sections it
// names. The section writers run for real; only the paths, the settings and the write are the test's.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { existsSync, mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

const tmpRoot = mkdtempSync(join(tmpdir(), 'marveen-shared-rules-test-'))
process.env.CLAUDECLAW_ENV_DIR = tmpRoot
// The block records (generated-block-preserve.ts) live here, as on an install.
mkdirSync(join(tmpRoot, 'store'))

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  STORE_DIR: join(tmpRoot, 'store'), PROJECT_ROOT: tmpRoot, MAIN_AGENT_ID: 'agent-a', APP_TZ: 'Europe/Budapest',
}))
const settings: Record<string, string> = {}
vi.mock('../settings-store.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../settings-store.js')>()
  return { ...real, getEffectiveSettingValue: (key: string) => settings[key] ?? real.getEffectiveSettingValue(key) }
})
vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-config.js')>()),
  agentDir: (name: string) => join(tmpRoot, 'agents', name),
  listAgentNames: () => ['agent-b'],
  readAgentCapabilities: () => [],
}))
const writes: string[] = []
let failOn = ''
vi.mock('../web/atomic-write.js', () => ({
  atomicWriteFileSync: (path: string, content: string) => {
    if (failOn && path.endsWith(failOn)) throw new Error('disk full')
    writes.push(path)
    writeFileSync(path, content, 'utf-8')
  },
}))

const S = await import('../web/agent-scaffold.js')
const { ensureSharedRulesSection } = await import('../web/shared-rules-section.js')
const { apiHelperRestoreReceiptPath } = await import('../web/api-helper-restore-receipt.js')
const { logger } = await import('../logger.js')

const FILE = join(tmpRoot, 'SHARED_RULES.md')
const MARKERS = '<!-- BEGIN GENERATED: shared-rules -->\n<!-- END GENERATED: shared-rules -->'
const mdPath = (n: string) => join(n === 'agent-a' ? tmpRoot : join(tmpRoot, 'agents', n), 'CLAUDE.md')
const read = (n: string) => readFileSync(mdPath(n), 'utf-8')
const details = (n: string) => readFileSync(join(dirname(mdPath(n)), 'CLAUDE-details.md'), 'utf-8')
const begin = (id: string) => `<!-- BEGIN GENERATED: ${id} `
const block = (t: string, id: string) => t.slice(t.indexOf(begin(id)), t.indexOf(`<!-- END GENERATED: ${id} -->`))
const REPLACED = ['message-close', 'background-checkpoint', 'pane-at-escape']
// Spelled out here, not imported: a name dropped from the code's list has to turn a test red.
const NEVER = ['autonomy-wiring', 'system-directive-auth', 'fleet-auth', 'evidence-rule', 'memory-search-label', 'mcp-list-channel']
function start(n: string): string {
  ensureSharedRulesSection(n)
  S.ensureAutonomySection(n)
  S.ensureSystemDirectiveAuthSection(n)
  S.ensureAgentIdHeaderSection(n)
  S.ensureMemorySearchLabelSection(n)
  S.ensureFleetAuthSection(n)
  S.ensureEvidenceSection(n)
  S.ensureMcpListChannelSection(n)
  S.ensureMessageCloseSection(n)
  S.ensureBackgroundCheckpointSection(n)
  S.ensurePaneAtEscapeSection(n)
  ensureSharedRulesSection(n, 'after-writers')
  return read(n)
}

beforeEach(() => {
  for (const n of ['agent-a', 'agent-b']) {
    mkdirSync(dirname(mdPath(n)), { recursive: true })
    rmSync(join(dirname(mdPath(n)), 'CLAUDE-details.md'), { force: true })
    rmSync(join(tmpRoot, 'agents', n, '.claude'), { recursive: true, force: true })
    writeFileSync(mdPath(n), `# ${n}\n\nown text\n\n${MARKERS}\n\nown tail\n`)
  }
  writeFileSync(FILE, `<!-- replaces: ${REPLACED.join(', ')} -->\n## Shared\n\nI am {AGENT}, {AGENT}, in {AGENT_DIR}.\n`)
  settings.CLAUDEMD_SHARED_RULES = '1'
  settings.CLAUDEMD_COMPACT = '0'
  failOn = ''
  writes.length = 0
})
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }))

describe('CLAUDEMD_SHARED_RULES', () => {
  it.each(['agent-a', 'agent-b'])('%s: the text stands in the block, the named sections only in the details file', (n) => {
    for (const compact of ['0', '1']) {
      settings.CLAUDEMD_COMPACT = compact
      const text = start(n)
      const file = join(dirname(mdPath(n)), 'CLAUDE-details.md')
      expect(text).toContain(`## Shared\n\nI am ${n}, ${n}, in ${dirname(mdPath(n))}.\n\nA fájlból kihagyott szakaszok teljes szövege: ${file}, szakaszok: ${REPLACED.join(', ')}.\n<!-- END GENERATED: shared-rules -->\n\nown tail\n`)
      for (const id of REPLACED) {
        expect([id, text.includes(begin(id)), details(n).includes(begin(id))]).toEqual([id, false, true])
      }
      expect(text).toContain(begin('agent-id-header'))
      writes.length = 0
      expect(start(n)).toBe(text)
      expect(writes).toEqual([])
    }
  })

  it('a section already in the file leaves it, and a line written into it by hand stays', () => {
    settings.CLAUDEMD_SHARED_RULES = '0'
    const before = start('agent-b')
    writeFileSync(mdPath('agent-b'), before.replace('<!-- END GENERATED: message-close -->', 'HAND LINE\n$&'))
    settings.CLAUDEMD_SHARED_RULES = '1'
    const text = start('agent-b')
    expect(text).not.toContain(begin('message-close'))
    expect(text).toContain('\nHAND LINE\n')
    expect(text).toContain('own text')
    expect(text).toContain('own tail')
  })

  it('without the markers nothing changes, whatever the setting says', () => {
    writeFileSync(mdPath('agent-b'), '# agent-b\n')
    const withFile = start('agent-b')
    writeFileSync(mdPath('agent-b'), '# agent-b\n')
    settings.CLAUDEMD_SHARED_RULES = '0'
    expect(start('agent-b')).toBe(withFile)
    expect(withFile).toContain(begin('message-close'))
  })

  it('switched off: the block is empty and the sections are back', () => {
    start('agent-b')
    settings.CLAUDEMD_SHARED_RULES = '0'
    const text = start('agent-b')
    expect(text).not.toContain('## Shared')
    expect(text).not.toContain('CLAUDE-details.md, szakaszok')
    for (const id of REPLACED) expect(text).toContain(begin(id))
  })

  it.each([['missing', () => rmSync(FILE)], ['comment only', () => writeFileSync(FILE, '<!-- replaces: message-close -->\n')]])(
    'the file %s: the last text stays', (_what, breakFile) => {
      const text = start('agent-b')
      breakFile()
      expect(start('agent-b')).toBe(text)
    })

  it.each(['agent-a', 'agent-b'].flatMap((n) => [
    [n, 'a whole section', '<!-- BEGIN GENERATED: evidence-rule (auto-generated, do not edit by hand) -->\nmine\n<!-- END GENERATED: evidence-rule -->'],
    [n, 'a lone begin marker', '<!-- BEGIN GENERATED: fleet-auth (auto-generated, do not edit by hand) -->'],
    [n, 'a lone end marker', '<!-- END GENERATED: shared-rules -->'],
  ]))('%s: %s in the shared text: the last text stays, with a warning', (n, _what, marker) => {
    const text = start(n)
    writeFileSync(FILE, `## Shared, new\n\n${marker}\n\nrest\n`)
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never)
    const after = start(n)
    const said = warn.mock.calls.filter((c) => String(c[1]).includes('generated-section marker')).length
    warn.mockRestore()
    expect(after).toBe(text)
    expect(said).toBeGreaterThan(0)
  })

  it.each(['agent-a', 'agent-b'])('%s: a mention in the shared text does not stand for the section; one written by hand does', (n) => {
    writeFileSync(FILE, '## Shared\n\nLook at the X-Memory-Search line. AUTH-szabály: see below.\n')
    const text = start(n)
    for (const id of ['memory-search-label', 'fleet-auth']) expect(text).toContain(begin(id))
    writeFileSync(mdPath(n), `# ${n}\n\nX-Memory-Search, AUTH-szabály by hand\n\n${MARKERS}\n`)
    const byHand = start(n)
    for (const id of ['memory-search-label', 'fleet-auth']) expect(byHand).not.toContain(begin(id))
  })

  it('the details file cannot be written: the section stays in CLAUDE.md', () => {
    failOn = 'CLAUDE-details.md'
    const text = start('agent-b')
    expect(text).toContain(begin('message-close'))
    expect(text).not.toContain('CLAUDE-details.md, szakaszok')
  })

  it.each(['0', '1'])('the details file keeps an older text and cannot be written (compact %s): the section comes back in full', (compact) => {
    settings.CLAUDEMD_COMPACT = compact
    start('agent-b')
    const file = join(dirname(mdPath('agent-b')), 'CLAUDE-details.md')
    const full = details('agent-b')
    writeFileSync(file, full.replace(/(BEGIN GENERATED: background-checkpoint [^\n]*\n)[^\n]*/, '$1## an older heading'))
    failOn = 'CLAUDE-details.md'
    const text = start('agent-b')
    expect([text.includes(begin('background-checkpoint')), text.includes(begin('message-close'))]).toEqual([true, false])
    expect(block(text, 'background-checkpoint')).toBe(block(full, 'background-checkpoint'))
    expect(text).toContain('CLAUDE-details.md, szakaszok: message-close, pane-at-escape.')
  })

  it.each(NEVER.flatMap((id) => [[id, 'agent-a'], [id, 'agent-b']]))('%s is never replaced (%s): it stays as without the file, with a warning', (id, n) => {
    for (const compact of ['0', '1']) {
      settings.CLAUDEMD_COMPACT = compact
      settings.CLAUDEMD_SHARED_RULES = '0'
      const today = block(start(n), id)
      expect(today).toContain(begin(id))
      writeFileSync(FILE, `<!-- replaces: ${id} -->\n## Shared\n`)
      settings.CLAUDEMD_SHARED_RULES = '1'
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never)
      const text = start(n)
      const said = warn.mock.calls.filter((c) => String(c[1]).includes('never replaced')).map((c) => c[0])
      warn.mockRestore()
      expect(text).toContain('## Shared')
      expect(block(text, id)).toBe(today)
      expect(text).not.toContain('CLAUDE-details.md, szakaszok')
      expect(said).toEqual([{ name: n, ignored: [id] }])
    }
  })

  it.each(['agent-a', 'agent-b'])('%s: api-helper on the replaces line leaves CLAUDE.md, with its complete text in the details file and no restore receipt', (n) => {
    const pass = () => {
      ensureSharedRulesSection(n)
      S.ensureApiHelperSection(n)
      ensureSharedRulesSection(n, 'after-writers')
      return read(n)
    }
    settings.CLAUDEMD_SHARED_RULES = '0'
    const before = block(pass(), 'api-helper')
    expect(before).toContain(S.buildLegacyApiHelperBody(n))
    const receipt = apiHelperRestoreReceiptPath(join(tmpRoot, 'store'), mdPath(n))
    mkdirSync(dirname(receipt), { recursive: true })
    writeFileSync(receipt, '{}')
    writeFileSync(FILE, '<!-- replaces: api-helper -->\n## Shared\n')
    settings.CLAUDEMD_SHARED_RULES = '1'
    const text = pass()
    expect([text.includes(begin('api-helper')), block(details(n), 'api-helper') === before, existsSync(receipt)]).toEqual([false, true, false])
    expect(text).toContain('CLAUDE-details.md, szakaszok: api-helper.')
    writes.length = 0
    expect([pass() === text, writes]).toEqual([true, []])
    settings.CLAUDEMD_SHARED_RULES = '0'
    expect(block(pass(), 'api-helper')).toBe(before)
  })

  it('an agent that cannot use the API helper keeps in full the sections that need it', () => {
    const file = join(dirname(mdPath('agent-b')), '.claude', 'settings.json')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ permissions: { deny: ['Bash(bash:*)'] } }))
    writeFileSync(FILE, '<!-- replaces: agent-id-header, message-close, memory-fact-change, pane-at-escape -->\n## Shared\n')
    ensureSharedRulesSection('agent-b')
    S.ensureMemoryFactChangeSection('agent-b')
    const text = start('agent-b')
    expect(['agent-id-header', 'message-close', 'memory-fact-change', 'pane-at-escape'].map((id) => text.includes(begin(id))))
      .toEqual([true, true, true, false])
    expect(text).toContain('CLAUDE-details.md, szakaszok: pane-at-escape.')
  })

  it('the dashboard start runs it before the main agent section writers and again after them', () => {
    const web = readFileSync(join(import.meta.dirname, '..', 'web.ts'), 'utf-8')
    const at = (call: string) => web.indexOf(`\n    ${call}\n`)
    expect(at('ensureSharedRulesSection(MAIN_AGENT_ID)')).toBeGreaterThan(-1)
    expect(at('ensureSharedRulesSection(MAIN_AGENT_ID)')).toBeLessThan(at('ensureAutonomySection(MAIN_AGENT_ID)'))
    expect(at("ensureSharedRulesSection(MAIN_AGENT_ID, 'after-writers')")).toBeGreaterThan(at('ensurePaneAtEscapeSection(MAIN_AGENT_ID)'))
  })

  it.each(['agent-a', 'agent-b'])('%s: the last line of the block names only the sections that left', (n) => {
    writeFileSync(FILE, '<!-- replaces: message-close, fleet-roster, evidence-rule, no-such-section -->\n## Shared\n')
    const text = start(n)
    const file = join(dirname(mdPath(n)), 'CLAUDE-details.md')
    expect(text).toContain(`## Shared\n\nA fájlból kihagyott szakaszok teljes szövege: ${file}, szakaszok: message-close.\n<!-- END GENERATED: shared-rules -->`)
    writes.length = 0
    expect(start(n)).toBe(text)
    expect(writes).toEqual([])
  })

  it('a block with no text in the details file is never left out', () => {
    writeFileSync(FILE, '<!-- replaces: fleet-roster, shared-rules -->\n## Shared\n')
    ensureSharedRulesSection('agent-b')
    S.ensureFleetRosterSection('agent-b')
    expect(read('agent-b')).toContain(begin('fleet-roster'))
    expect(start('agent-b')).toContain('## Shared')
  })
})
