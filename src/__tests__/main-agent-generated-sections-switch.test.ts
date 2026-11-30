// MAIN_AGENT_GENERATED_SECTIONS=off: the dashboard start leaves the main agent's
// CLAUDE.md alone (no BEGIN GENERATED rule section appended or refreshed).
// Measured 2026-11-29 on a live install: a hand-condensed 211-line main CLAUDE.md
// was back at 485 lines with 9 generated blocks two seconds after the dashboard
// process started, because web.ts runs every ensure*Section(MAIN_AGENT_ID) on
// each start and nothing could switch that off.
//
// Two halves:
//  1. the switch itself resolves from the install .env (on by default, off only
//     for 0/false/no/off), read through env.ts's CLAUDECLAW_ENV_DIR test seam;
//  2. web.ts wires it: every main-agent rule-section ensure sits inside the
//     guard, the guard sits inside the !servicesOff branch, and the federation
//     onboarding block (a feature block) stays outside it. A section added later
//     outside the guard fails here.
import { describe, it, expect, afterAll, vi } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const savedDir = process.env.CLAUDECLAW_ENV_DIR
const savedVar = process.env.MAIN_AGENT_GENERATED_SECTIONS

afterAll(() => {
  if (savedDir === undefined) delete process.env.CLAUDECLAW_ENV_DIR
  else process.env.CLAUDECLAW_ENV_DIR = savedDir
  if (savedVar === undefined) delete process.env.MAIN_AGENT_GENERATED_SECTIONS
  else process.env.MAIN_AGENT_GENERATED_SECTIONS = savedVar
  vi.resetModules()
})

async function enabledWith(envContent: string | null): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), 'main-gen-sections-'))
  if (envContent !== null) writeFileSync(join(dir, '.env'), envContent)
  process.env.CLAUDECLAW_ENV_DIR = dir
  vi.resetModules()
  const { mainAgentGeneratedSectionsEnabled } = await import('../config.js')
  return mainAgentGeneratedSectionsEnabled()
}

describe('mainAgentGeneratedSectionsEnabled (install .env)', () => {
  it('is on without a .env, without the key, and with an empty value', async () => {
    expect(await enabledWith(null)).toBe(true)
    expect(await enabledWith('OTHER=1\n')).toBe(true)
    expect(await enabledWith('MAIN_AGENT_GENERATED_SECTIONS=\n')).toBe(true)
  })

  it.each(['off', 'OFF', ' off ', '0', 'false', 'False', 'no'])('is off for %j', async (v) => {
    expect(await enabledWith(`MAIN_AGENT_GENERATED_SECTIONS=${v}\n`)).toBe(false)
  })

  it.each(['on', '1', 'true', 'yes', 'anything'])('stays on for %j', async (v) => {
    expect(await enabledWith(`MAIN_AGENT_GENERATED_SECTIONS=${v}\n`)).toBe(true)
  })

  it('reads the .env only: process.env alone does not switch it off', async () => {
    process.env.MAIN_AGENT_GENERATED_SECTIONS = 'off'
    try {
      expect(await enabledWith('OTHER=1\n')).toBe(true)
    } finally {
      delete process.env.MAIN_AGENT_GENERATED_SECTIONS
    }
  })
})

const SRC = join(__dirname, '..')
const stripComments = (s: string) => s.replace(/^\s*\/\/.*$/gm, '')
const WEB = stripComments(readFileSync(join(SRC, 'web.ts'), 'utf-8'))
const MAIN_ENSURE = /\bensure\w+Section\(MAIN_AGENT_ID\)/g

// The text of the block opened by `opener` (from its `{` to the matching `}`).
function blockAfter(src: string, opener: string): string {
  const at = src.indexOf(opener)
  expect(at, `${opener} not found in web.ts`).toBeGreaterThanOrEqual(0)
  const open = src.indexOf('{', at)
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}' && --depth === 0) return src.slice(open, i + 1)
  }
  throw new Error(`unbalanced block after ${opener}`)
}

describe('web.ts wiring', () => {
  const guard = blockAfter(WEB, 'if (mainAgentGeneratedSectionsEnabled()) {')

  it('imports the switch from config.js', () => {
    expect(WEB).toMatch(/import \{[^}]*\bmainAgentGeneratedSectionsEnabled\b[^}]*\} from '\.\/config\.js'/)
  })

  it('has exactly one guard, inside the !servicesOff branch', () => {
    expect(WEB.split('mainAgentGeneratedSectionsEnabled()').length - 1).toBe(1)
    const live = blockAfter(WEB, 'if (!servicesOff) {\n    ensureFederationClaudeMdSection()')
    expect(live).toContain('if (mainAgentGeneratedSectionsEnabled()) {')
  })

  it('every main-agent rule-section ensure in web.ts is inside the guard', () => {
    const all = WEB.match(MAIN_ENSURE) ?? []
    const inside = guard.match(MAIN_ENSURE) ?? []
    // The sections this PR found at the call site; more may be added later.
    expect(inside.length).toBeGreaterThanOrEqual(13)
    expect(inside).toEqual(all)
    for (const name of ['ensureAutonomySection', 'ensureEvidenceSection', 'ensureApiHelperSection', 'ensureBackgroundCheckpointSection', 'ensurePaneAtEscapeSection']) {
      expect(guard).toContain(`${name}(MAIN_AGENT_ID)`)
    }
  })

  it('leaves the federation onboarding ensure outside the guard', () => {
    expect(WEB).toContain('ensureFederationClaudeMdSection()')
    expect(guard).not.toContain('ensureFederationClaudeMdSection')
  })

  it('no other non-test source writes a rule section into the main agent CLAUDE.md', () => {
    const hits: string[] = []
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f)
        if (statSync(p).isDirectory()) {
          if (f !== '__tests__' && f !== 'node_modules') walk(p)
        } else if (p.endsWith('.ts') && !p.endsWith('.test.ts') && p !== join(SRC, 'web.ts')) {
          if (MAIN_ENSURE.test(stripComments(readFileSync(p, 'utf-8')))) hits.push(p)
          MAIN_ENSURE.lastIndex = 0
        }
      }
    }
    walk(SRC)
    expect(hits).toEqual([])
  })
})
