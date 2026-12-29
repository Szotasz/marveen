// The creation prompt of a sub-agent's CLAUDE.md, pinned byte for byte (MIOAGENTINSTALL1114, PR-I3; plan 4.3, N12).
//
// The two install-dependent rule texts of that prompt (the unknown-sender golden rule and the eight fleet rules) are
// lifted into one renderer, renderFleetBaseRules, so that a package agent gets the same text in its shell. The lift
// must not change the prompt a hand-made agent is created from: this file was written and run green on the code
// BEFORE the lift, and pins the sha256 of the whole prompt for every input the two texts depend on (plan 4.3,
// addendum (5)): the language, the helper recipes or the curl ones, an own token or the shared one, a configured
// Drive folder or none. The temp root is replaced by a fixed word before hashing, so the hash is the same on every
// machine.
//
// When a later change edits the creation prompt on purpose, these hashes change with it: update them in the same
// change, after reading the new prompt.
import { describe, it, expect, vi, afterAll } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readdirSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const tmpRoot = mkdtempSync(join(tmpdir(), 'marveen-fleet-base-rules-char-'))
// readEnvFile (src/env.ts) takes its folder from this at import time.
process.env.CLAUDECLAW_ENV_DIR = tmpRoot

const drive = { value: '' }
vi.mock('../config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../config.js')>()
  return {
    ...real,
    STORE_DIR: '/nonexistent/claudeclaw-test-store',
    PROJECT_ROOT: tmpRoot,
    OWNER_NAME: 'TestOwner',
    MAIN_AGENT_ID: 'agent-a',
    HEARTBEAT_AGENT_ID: 'heartbeat',
    BOT_NAME: 'Botty',
    CHANNEL_PROVIDER: 'telegram',
    WEB_PORT: 3420,
    OWNER_DRIVE_FOLDER: '',
    DASHBOARD_PUBLIC_URL: '',
    AGENT_API_ORIGIN: '',
    APP_TZ: 'Europe/Budapest',
    mainAgentRecipientLedgerEnabled: () => false,
  }
})
vi.mock('../settings-store.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../settings-store.js')>()
  return {
    ...real,
    getEffectiveSettingValue: (key: string) => {
      if (key === 'AGENT_TOKENS') return '1'
      if (key === 'OWNER_DRIVE_FOLDER') return drive.value
      return real.getEffectiveSettingValue(key)
    },
  }
})
vi.mock('../web/agent-config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/agent-config.js')>()
  return {
    ...real,
    agentDir: (name: string) => join(tmpRoot, 'agents', name),
    agentConfigRoot: () => join(tmpRoot, 'agents'),
    listAgentNames: () => ['own-helper', 'own-curl', 'shared-helper', 'shared-curl'],
    readAgentCapabilities: () => [],
  }
})
const captured = { prompt: '' }
vi.mock('../agent.js', () => ({
  runAgent: async (prompt: string) => { captured.prompt = prompt; return { text: '# Generated\n' } },
}))
vi.mock('../web/atomic-write.js', () => ({
  atomicWriteFileSync: (path: string, content: string) => writeFileSync(path, content, 'utf-8'),
}))

mkdirSync(join(tmpRoot, 'templates', 'profiles'), { recursive: true })
for (const f of readdirSync(join(__dirname, '..', '..', 'templates', 'profiles'))) {
  copyFileSync(join(__dirname, '..', '..', 'templates', 'profiles', f), join(tmpRoot, 'templates', 'profiles', f))
}
for (const n of ['own-helper', 'own-curl', 'shared-helper', 'shared-curl']) mkdirSync(join(tmpRoot, 'agents', n, '.claude'), { recursive: true })
for (const n of ['own-helper', 'own-curl']) writeFileSync(join(tmpRoot, 'agents', n, '.dashboard-token'), 'c'.repeat(64), { mode: 0o600 })
for (const n of ['own-curl', 'shared-curl']) {
  writeFileSync(join(tmpRoot, 'agents', n, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Bash(bash:*)'] } }), 'utf-8')
}

const sc = await import('../web/agent-scaffold.js')

afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }))

function setLang(lang: 'hu' | 'en'): void {
  writeFileSync(join(tmpRoot, '.env'), `AGENT_TEXT_LANG=${lang}\n`, 'utf-8')
}

async function promptFor(lang: 'hu' | 'en', name: string, driveFolder: string): Promise<string> {
  setLang(lang)
  drive.value = driveFolder
  captured.prompt = ''
  await sc.generateClaudeMd(name, 'Keeps the books.', 'claude-sonnet-4-6')
  return captured.prompt.split(tmpRoot).join('<ROOT>')
}

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

// Measured on develop c0951d76f, BEFORE renderFleetBaseRules was lifted out of the two prompts.
// Re-pinned for the memory-search wording (#1974 relaxed pass): only that sentence differs in each variant.
// Re-pinned when the server began to append the shared sections itself (claude-md-fixed-sections.test.ts): the prompt shows them
// with the agent's name filled in and asks for the agent's own part only; the curl daily log has its line break escaped.
// Re-pinned for the helper's schedule-propose recipe (SCHEDPROPOSETEXT1219): only the helper variants change.
// Re-pinned for that recipe's --summary-file (GAPPROVALSUMMARY1223): only the helper variants change.
const EXPECTED: Record<string, string> = {
  'en:own-curl:drive=none': 'cd2a7aeaf7d70bfcea2455150959b1866874a62c7e4bdc7dcdb1c3e6606833c9',
  'en:own-curl:drive=set': '80b76e604ecc07c8fbc9129e45d5f234766755b57f7a66db217e417c2ca82913',
  'en:own-helper:drive=none': '6d8a32bb028bc44ece25a22b5787a495d038b5bd1532ceb56e76fd8b68975490',
  'en:own-helper:drive=set': '385b1c513aef602253a95cf0f7ed8ab045a728ee216429aef619a818ce41c899',
  'en:shared-curl:drive=none': '442dcae3ed866e8a9d579ec52ab26e2e17d46c8a1cd5756a011c02e2de270e8b',
  'en:shared-curl:drive=set': '2ba60820f6d17a54b7454b0542b57c009d94e1b270f02921ba84b596436fddfa',
  'en:shared-helper:drive=none': '5c37b49202d78e96d08d14647fba701420f508dd706e5919d04710b66d377546',
  'en:shared-helper:drive=set': '37340d541e9d95c64642517807b9037e26b420afcabb8e77c64645fa63be844d',
  'hu:own-curl:drive=none': '4b9c68ba22f7297cf12ae8124724303e1bc4d55209762da264738d72d5f13d87',
  'hu:own-curl:drive=set': '78202f07a7f20e1ce7b5ef5aa27857697bdd80476bad688fab1739eb7ec4580b',
  'hu:own-helper:drive=none': 'e87afdb93c59b3209d87af92ef0a428f7250ed5f55bce8f5865679d70ad1db51',
  'hu:own-helper:drive=set': '5a48d054a35ca7154940c565327c52f31d08b82b468aeef5e0511d8d1511115c',
  'hu:shared-curl:drive=none': '4e3dc2a1a77e8a01cc9a5ce2089d7b83b7e95ad589ad95287aabca5862b5798b',
  'hu:shared-curl:drive=set': 'da1cc66264241fc564b77faa3746f46f4ba1313fa2a397a137dd7aba9a9e2481',
  'hu:shared-helper:drive=none': '1e6cf6a66494ccba3249c4b1c5b6be316d14d1c0c7f268e5e0f12f5e2aa12cf0',
  'hu:shared-helper:drive=set': '70ca7b788436c074de3eda4ef35383a24c5fcb8aa77ae3f0c58d0e97e50615dd',
}

describe('the sub-agent creation prompt is byte-identical across the fleet base rules lift (N12)', () => {
  it('every variant of language, helper, own token and Drive folder hashes as before', async () => {
    const actual: Record<string, string> = {}
    // The prompt names the host zone (SCAFFOLDTZ1206): pinned to the mocked APP_TZ, so the hashes hold on every host.
    const savedTz = process.env.TZ
    process.env.TZ = 'Europe/Budapest'
    try {
      for (const lang of ['hu', 'en'] as const) {
        for (const name of ['own-helper', 'own-curl', 'shared-helper', 'shared-curl']) {
          for (const d of ['', 'DRIVEFOLDER123']) {
            const p = await promptFor(lang, name, d)
            expect(p.length).toBeGreaterThan(1000)
            actual[`${lang}:${name}:drive=${d ? 'set' : 'none'}`] = sha(p)
          }
        }
      }
    } finally {
      if (savedTz === undefined) delete process.env.TZ
      else process.env.TZ = savedTz
    }
    expect(actual).toEqual(EXPECTED)
  })

  it('the prompt embeds fleetBaseRulesTemplate verbatim, in both languages (one source)', async () => {
    for (const lang of ['hu', 'en'] as const) {
      for (const name of ['own-helper', 'shared-curl']) {
        const p = await promptFor(lang, name, 'DRIVEFOLDER123')
        const tokenPath = name === 'own-helper' ? '<ROOT>/agents/own-helper/.dashboard-token' : '<ROOT>/store/.dashboard-token'
        setLang(lang)
        const t = sc.fleetBaseRulesTemplate({ agentName: name, lang, helper: name === 'own-helper', tokenPath, driveFolder: 'DRIVEFOLDER123' })
        expect(p).toContain(t.split(tmpRoot).join('<ROOT>').split('AGENT_NAME').join(name) + '\n</appended_sections>')
      }
    }
  })

  it('the variants differ where the inputs differ (the matrix is not degenerate)', async () => {
    const a = await promptFor('hu', 'own-helper', '')
    expect(await promptFor('hu', 'own-helper', 'DRIVEFOLDER123')).toContain('drive/folders/DRIVEFOLDER123')
    expect(a).not.toContain('drive/folders/')
    expect(await promptFor('hu', 'shared-curl', '')).toContain('curl -s -X POST')
    expect(a).toContain('marveen-api.sh message own-helper agent-a')
    expect(await promptFor('en', 'own-helper', '')).toContain('## Fleet rules (UNBREAKABLE')
    expect(await promptFor('hu', 'own-curl', '')).toContain('agents/own-curl/.dashboard-token')
    expect(await promptFor('hu', 'shared-curl', '')).not.toContain('agents/shared-curl/.dashboard-token')
  })
})
