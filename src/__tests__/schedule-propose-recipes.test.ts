// SCHEDPROPOSETEXT1219: the generated CLAUDE.md texts know the helper's schedule-propose verb and its exit code 4.
// They used to say that only the main agent can change a schedule and that the helper only reads, while the server takes
// a proposal from any agent for its own task (schedule-change-approval.ts). The wording is not pinned here, only that
// each place names the verb and the code, and that the old claims are gone.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const tmpRoot = mkdtempSync(join(tmpdir(), 'marveen-sched-text-'))
process.env.CLAUDECLAW_ENV_DIR = tmpRoot
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }))

vi.mock('../config.js', async (orig) => ({
  ...(await orig<typeof import('../config.js')>()),
  STORE_DIR: '/nonexistent/claudeclaw-test-store', PROJECT_ROOT: tmpRoot, OWNER_NAME: 'TestOwner', MAIN_AGENT_ID: 'agent-a', BOT_NAME: 'Botty',
}))
vi.mock('../web/agent-config.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-config.js')>()),
  agentDir: (name: string) => join(tmpRoot, 'agents', name),
  agentConfigRoot: () => join(tmpRoot, 'agents'),
  listAgentNames: () => ['helper'],
  readAgentCapabilities: () => [],
}))

const ROOT = join(import.meta.dirname, '..', '..')
const PROFILES = join(ROOT, 'templates', 'profiles')
mkdirSync(join(tmpRoot, 'templates', 'profiles'), { recursive: true })
for (const f of readdirSync(PROFILES)) copyFileSync(join(PROFILES, f), join(tmpRoot, 'templates', 'profiles', f))
mkdirSync(join(tmpRoot, 'agents', 'helper', '.claude'), { recursive: true })

// @ts-expect-error -- plain .mjs hook script, no types
const { gateDecision } = await import('../../scripts/self-pace-gate.mjs')
const sc = await import('../web/agent-scaffold.js')
const setLang = (lang: string) => writeFileSync(join(tmpRoot, '.env'), `AGENT_TEXT_LANG=${lang}\n`)

const OLD_CLAIMS = {
  hu: ['létrehozni vagy módosítani csak a fő ágens tud', 'nem hozhatsz létre és nem módosíthatsz: ha kell', 'ütemezést írni vele nem lehet', 'nincs ütemezés-igéje'],
  en: ['only the main agent can create or change a schedule', 'cannot create or change a schedule: if you need', 'you cannot write a schedule with it', 'has no schedule verb'],
}
const TEMPLATE = { hu: 'templates/CLAUDE.md.template', en: 'templates/en/CLAUDE.md.template' }

describe.each(['hu', 'en'] as const)('the schedule texts (%s)', (lang) => {
  beforeEach(() => setLang(lang))

  const places: Array<[string, () => string | Promise<string>]> = [
    ['the strict-profile block', () => sc.buildStrictApiBody('helper')],
    ['the helper block of a sub-agent', () => sc.buildApiHelperBody('helper')],
    ['the helper block of the main agent', () => sc.buildApiHelperBody('agent-a')],
    ['the schedule section of a new CLAUDE.md', () => sc.claudeMdFixedSections('helper')],
    ['the main agent\'s template', () => readFileSync(join(ROOT, TEMPLATE[lang]), 'utf-8')],
  ]

  it.each(places)('%s names schedule-propose and makes none of the old claims', async (_, build) => {
    const text = await build()
    expect(text).toContain('schedule-propose')
    for (const claim of OLD_CLAIMS[lang]) expect(text).not.toContain(claim)
  })

  // The section says in one breath that the self-pace gate refuses schedule writes and that this call is allowed.
  it('the recipe the schedule section prints passes the self-pace gate, a direct write does not', async () => {
    const recipe = (await sc.claudeMdFixedSections('helper')).split('\n').find((l) => l.includes(' schedule-propose '))
    expect(recipe).toMatch(/^bash \S+marveen-api\.sh schedule-propose helper <\S+> <\S+>$/)
    const call = recipe!.replace(/<\S+> <\S+>$/, 'daily-report /tmp/changes.json')
    expect(gateDecision('Bash', { command: call }).deny).toBe(false)
    expect(gateDecision('Bash', { command: 'curl -X PUT http://localhost:3420/api/schedules/daily-report -d @/tmp/changes.json' }).deny).toBe(true)
  })

  it.each(places.filter(([name]) => !name.startsWith('the schedule section')))('%s lists exit code 4', async (_, build) => {
    expect(await build()).toMatch(/[;.]\s+4 = [^\n]*(?:\n[^\n]*)?schedule-propose/)
  })
})
