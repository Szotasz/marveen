// CLAUDEMD_SHARED_RULES_FILE (opt-in, default empty): one operator-written text in place of the generated sections it
// names. The section writers run for real; only the paths, the settings and the write are the test's.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from 'node:fs'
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

const FILE = join(tmpRoot, 'shared.md')
const MARKERS = '<!-- BEGIN GENERATED: shared-rules -->\n<!-- END GENERATED: shared-rules -->'
const mdPath = (n: string) => join(n === 'agent-a' ? tmpRoot : join(tmpRoot, 'agents', n), 'CLAUDE.md')
const read = (n: string) => readFileSync(mdPath(n), 'utf-8')
const details = (n: string) => readFileSync(join(dirname(mdPath(n)), 'CLAUDE-details.md'), 'utf-8')
const begin = (id: string) => `<!-- BEGIN GENERATED: ${id} `
function start(n: string): string {
  ensureSharedRulesSection(n)
  S.ensureAutonomySection(n)
  S.ensureEvidenceSection(n)
  S.ensureMcpListChannelSection(n)
  S.ensureFleetAuthSection(n)
  return read(n)
}

beforeEach(() => {
  for (const n of ['agent-a', 'agent-b']) {
    mkdirSync(dirname(mdPath(n)), { recursive: true })
    rmSync(join(dirname(mdPath(n)), 'CLAUDE-details.md'), { force: true })
    writeFileSync(mdPath(n), `# ${n}\n\nown text\n\n${MARKERS}\n\nown tail\n`)
  }
  writeFileSync(FILE, '<!-- replaces: autonomy-wiring, evidence-rule, mcp-list-channel -->\n## Shared\n\nI am {AGENT}, {AGENT}, in {AGENT_DIR}.\n')
  settings.CLAUDEMD_SHARED_RULES_FILE = 'shared.md'
  settings.CLAUDEMD_COMPACT = '0'
  failOn = ''
  writes.length = 0
})
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }))

describe('CLAUDEMD_SHARED_RULES_FILE', () => {
  it.each(['agent-a', 'agent-b'])('%s: the text stands in the block, the named sections only in the details file', (n) => {
    for (const compact of ['0', '1']) {
      settings.CLAUDEMD_COMPACT = compact
      const text = start(n)
      expect(text).toContain(`## Shared\n\nI am ${n}, ${n}, in ${dirname(mdPath(n))}.\n<!-- END GENERATED: shared-rules -->\n\nown tail\n`)
      for (const id of ['autonomy-wiring', 'evidence-rule', 'mcp-list-channel']) {
        expect([id, text.includes(begin(id)), details(n).includes(begin(id))]).toEqual([id, false, true])
      }
      expect(text).toContain(begin('fleet-auth'))
      writes.length = 0
      expect(start(n)).toBe(text)
      expect(writes).toEqual([])
    }
  })

  it('a section already in the file leaves it, and a line written into it by hand stays', () => {
    settings.CLAUDEMD_SHARED_RULES_FILE = ''
    const before = start('agent-b')
    writeFileSync(mdPath('agent-b'), before.replace('<!-- END GENERATED: autonomy-wiring -->', 'HAND LINE\n$&'))
    settings.CLAUDEMD_SHARED_RULES_FILE = FILE
    const text = start('agent-b')
    expect(text).not.toContain(begin('autonomy-wiring'))
    expect(text).toContain('\nHAND LINE\n')
    expect(text).toContain('own text')
    expect(text).toContain('own tail')
  })

  it('without the markers nothing changes, whatever the setting says', () => {
    writeFileSync(mdPath('agent-b'), '# agent-b\n')
    const withFile = start('agent-b')
    writeFileSync(mdPath('agent-b'), '# agent-b\n')
    settings.CLAUDEMD_SHARED_RULES_FILE = ''
    expect(start('agent-b')).toBe(withFile)
    expect(withFile).toContain(begin('autonomy-wiring'))
  })

  it('the setting cleared: the block is empty and the sections are back', () => {
    start('agent-b')
    settings.CLAUDEMD_SHARED_RULES_FILE = ''
    const text = start('agent-b')
    expect(text).not.toContain('## Shared')
    for (const id of ['autonomy-wiring', 'evidence-rule', 'mcp-list-channel']) expect(text).toContain(begin(id))
  })

  it.each([['missing', () => rmSync(FILE)], ['comment only', () => writeFileSync(FILE, '<!-- replaces: autonomy-wiring -->\n')]])(
    'the file %s: the last text stays', (_what, breakFile) => {
      const text = start('agent-b')
      breakFile()
      expect(start('agent-b')).toBe(text)
    })

  it('the details file cannot be written: the section stays in CLAUDE.md', () => {
    failOn = 'CLAUDE-details.md'
    expect(start('agent-b')).toContain(begin('autonomy-wiring'))
  })

  it.each(['0', '1'])('the details file keeps an older text and cannot be written (compact %s): the section comes back in full', (compact) => {
    settings.CLAUDEMD_COMPACT = compact
    start('agent-b')
    const file = join(dirname(mdPath('agent-b')), 'CLAUDE-details.md')
    const full = details('agent-b')
    writeFileSync(file, full.replace(/(BEGIN GENERATED: evidence-rule [^\n]*\n)[^\n]*/, '$1## an older heading'))
    failOn = 'CLAUDE-details.md'
    const text = start('agent-b')
    expect([text.includes(begin('evidence-rule')), text.includes(begin('autonomy-wiring'))]).toEqual([true, false])
    const block = (t: string) => t.slice(t.indexOf(begin('evidence-rule')), t.indexOf('<!-- END GENERATED: evidence-rule'))
    expect(block(text)).toBe(block(full))
  })

  it('a block with no text in the details file is never left out', () => {
    writeFileSync(FILE, '<!-- replaces: fleet-roster, shared-rules -->\n## Shared\n')
    ensureSharedRulesSection('agent-b')
    S.ensureFleetRosterSection('agent-b')
    expect(read('agent-b')).toContain(begin('fleet-roster'))
    expect(start('agent-b')).toContain('## Shared')
  })
})
