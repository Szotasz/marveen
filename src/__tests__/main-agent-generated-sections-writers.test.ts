// MAIN_AGENT_GENERATED_SECTIONS=off, enforced in the writers themselves.
// The guard in web.ts covers the dashboard start; startAgentProcess ->
// rewriteAgentClaudeMdOnStart(name) calls the same writers through a variable,
// so the switch must hold inside every writer that targets the main agent's
// CLAUDE.md (PROJECT_ROOT/CLAUDE.md), whoever calls it and however.
//
//  1. behaviour: every exported ensure*Section writer, called with the main
//     agent's name, leaves PROJECT_ROOT/CLAUDE.md byte-identical when the switch
//     is off, and the known 14 writers do write it when on; sub-agents are
//     written either way;
//  2. source: every site in agent-scaffold.ts that resolves the main CLAUDE.md
//     path sits behind mainAgentSectionsOff(name), and no other non-test source
//     refers to PROJECT_ROOT/CLAUDE.md beyond the known, non-rule-section users.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { tmpdir } from 'node:os'

const tmpRoot = mkdtempSync(join(tmpdir(), 'main-gen-writers-'))
const state = { enabled: true }

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  STORE_DIR: '/nonexistent/claudeclaw-test-store',
  PROJECT_ROOT: tmpRoot,
  OWNER_NAME: 'TestOwner',
  MAIN_AGENT_ID: 'agent-a',
  BOT_NAME: 'agent-a',
  CHANNEL_PROVIDER: 'telegram',
  WEB_PORT: 3420,
  OWNER_DRIVE_FOLDER: '',
  DASHBOARD_PUBLIC_URL: '',
  AGENT_API_ORIGIN: '',
  APP_TZ: 'Europe/Budapest',
}))

vi.mock('../env.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../env.js')>()),
  mainAgentGeneratedSectionsEnabled: () => state.enabled,
}))

vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-config.js')>()),
  agentDir: (name: string) => join(tmpRoot, 'agents', name),
  agentConfigRoot: () => join(tmpRoot, 'agents'),
  listAgentNames: () => ['agent-a', 'agent-b'],
  readAgentCapabilities: () => [],
}))

vi.mock('../web/atomic-write.js', () => ({
  atomicWriteFileSync: (path: string, content: string) => writeFileSync(path, content, 'utf-8'),
}))

const scaffold = await import('../web/agent-scaffold.js')

const MAIN = 'agent-a'
const MAIN_MD = join(tmpRoot, 'CLAUDE.md')
const SUB_MD = join(tmpRoot, 'agents', 'agent-b', 'CLAUDE.md')
const BASE = '# Main\n\nHand-condensed owner rules.\n'

// The 14 writers that resolve PROJECT_ROOT/CLAUDE.md for the main agent today.
const MAIN_WRITERS = [
  'ensureAutonomySection', 'ensureSkillsPathTrapSection', 'ensureSystemDirectiveAuthSection',
  'ensureAgentIdHeaderSection', 'ensureThinChiefHandoffSection', 'ensureMemorySearchLabelSection',
  'ensureMemoryFactChangeSection', 'ensureFleetAuthSection', 'ensureEvidenceSection',
  'ensureMcpListChannelSection', 'ensureMessageCloseSection', 'ensureApiHelperSection',
  'ensureBackgroundCheckpointSection', 'ensurePaneAtEscapeSection',
]

const sectionWriters = Object.entries(scaffold)
  .filter(([k, v]) => /^ensure\w*Section$/.test(k) && typeof v === 'function')
  .map(([k, v]) => [k, v as (name: string) => void] as const)

function runAll(name: string): string[] {
  const failed: string[] = []
  for (const [k, fn] of sectionWriters) {
    try { fn(name) } catch { failed.push(k) }
  }
  return failed
}

beforeEach(() => {
  mkdirSync(join(tmpRoot, 'agents', 'agent-b'), { recursive: true })
  writeFileSync(MAIN_MD, BASE, 'utf-8')
  writeFileSync(SUB_MD, BASE, 'utf-8')
})

describe('section writers honour MAIN_AGENT_GENERATED_SECTIONS', () => {
  it('finds every known main-agent writer among the exports', () => {
    const names = sectionWriters.map(([k]) => k)
    for (const w of MAIN_WRITERS) expect(names).toContain(w)
  })

  it('off: no exported section writer changes the main CLAUDE.md, one by one', () => {
    state.enabled = false
    for (const [k, fn] of sectionWriters) {
      try { fn(MAIN) } catch { /* a writer that needs more setup is still checked below */ }
      expect(readFileSync(MAIN_MD, 'utf-8'), k).toBe(BASE)
    }
    expect(scaffold.mainAgentSectionsOff(MAIN)).toBe(true)
  })

  it('on: each known writer adds its block to the main CLAUDE.md (control)', () => {
    state.enabled = true
    for (const w of MAIN_WRITERS) {
      writeFileSync(MAIN_MD, BASE, 'utf-8')
      ;(scaffold as Record<string, unknown> as Record<string, (n: string) => void>)[w](MAIN)
      expect(readFileSync(MAIN_MD, 'utf-8'), w).not.toBe(BASE)
    }
    expect(scaffold.mainAgentSectionsOff(MAIN)).toBe(false)
  })

  it('off: sub-agents are still written, the switch is main-agent only', () => {
    state.enabled = false
    runAll('agent-b')
    expect(readFileSync(SUB_MD, 'utf-8')).toContain('BEGIN GENERATED')
    expect(scaffold.mainAgentSectionsOff('agent-b')).toBe(false)
    expect(readFileSync(MAIN_MD, 'utf-8')).toBe(BASE)
  })
})

const SRC = join(__dirname, '..')
const stripComments = (s: string) => s.replace(/^\s*\/\/.*$/gm, '')
const MAIN_PATH = "join(PROJECT_ROOT, 'CLAUDE.md')"

describe('source: every main CLAUDE.md path is behind the switch', () => {
  it('each main-path site in agent-scaffold.ts is guarded in its own function', () => {
    const src = stripComments(readFileSync(join(SRC, 'web', 'agent-scaffold.ts'), 'utf-8'))
    const sites: number[] = []
    for (let i = src.indexOf(MAIN_PATH); i >= 0; i = src.indexOf(MAIN_PATH, i + 1)) sites.push(i)
    let guarded = 0
    for (const at of sites) {
      const line = src.slice(src.lastIndexOf('\n', at) + 1, src.indexOf('\n', at))
      // A settings-file exclusion list names the path but writes nothing.
      if (line.includes('claudeMdExcludes')) continue
      const fnStart = src.lastIndexOf('\nexport function ', at)
      const fnHead = src.slice(fnStart, at)
      expect(fnHead, `unguarded main CLAUDE.md site: ${line.trim()}`).toContain('if (mainAgentSectionsOff(name)) return')
      guarded++
    }
    expect(guarded).toBe(MAIN_WRITERS.length)
  })

  it('outside agent-scaffold.ts only the known non-rule-section users name the main CLAUDE.md', () => {
    // Fleet export/import, federation onboarding (its own feature block), the
    // persona read route and the rename step: none appends a rule section.
    const known = ['web/fleet-transfer.ts', 'web/federation/onboarding.ts', 'web/routes/marveen.ts', 'web/routes/onboarding.ts']
    const hits: string[] = []
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f)
        if (statSync(p).isDirectory()) {
          if (f !== '__tests__' && f !== 'node_modules') walk(p)
        } else if (p.endsWith('.ts') && !p.endsWith('.test.ts')) {
          const rel = relative(SRC, p)
          if (rel === join('web', 'agent-scaffold.ts')) continue
          if (stripComments(readFileSync(p, 'utf-8')).includes(MAIN_PATH)) hits.push(rel)
        }
      }
    }
    walk(SRC)
    expect(hits.sort()).toEqual(known.sort())
  })
})
