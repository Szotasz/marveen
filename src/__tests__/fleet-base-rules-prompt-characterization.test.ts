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
const EXPECTED: Record<string, string> = {
  'en:own-curl:drive=none': 'cbab2265c8f2eaf27e00e26b8ccc5aabea031c8b58151530652323b7a24844db',
  'en:own-curl:drive=set': 'c782415b76546adcf9156088e33cb52c2e81f690bee3e5df5930de05e7b57623',
  'en:own-helper:drive=none': '7cc3828cd547939d0daa4f940c1f00fa0aa875bf379feace11ede44f16cbf1eb',
  'en:own-helper:drive=set': '914c71135f590d31bfd45a0300e11aa58b3be3821f4e2ba81d24eb4221dbf354',
  'en:shared-curl:drive=none': 'b4e9667584538e9c36edef28c2e59edde9ab5d6b8ffdbbff668dfd465b50a392',
  'en:shared-curl:drive=set': 'c398556896c29db3834b7bb4e95c3bddb33eb6b6b47d318ff0ea5a573b61ad4a',
  'en:shared-helper:drive=none': 'a2cf5cb5d9e1077f26b8168eae1e788ff23e736340da6d73fd4528d653f16254',
  'en:shared-helper:drive=set': '38841792e5d8898fcd0bec7957e36107f70c53b30bd4b85c7b6bb2b36b2bda2d',
  'hu:own-curl:drive=none': '0c56e593a13694c90803cf9a75387fd36a00acb8b1357af985f2a8eab445e7f6',
  'hu:own-curl:drive=set': 'a15c3d83724f530d5ad5dff64bdf4fd463ff5062cd867ba93d46758c017891d2',
  'hu:own-helper:drive=none': 'b9806dafd8e9890ceec5b1ea26529667f1ef5dfab6ca6bf498911ade45aae689',
  'hu:own-helper:drive=set': 'c4101c0410ee1e9528d13f5b8037e35f1245d63e269d9da403529dd3adbdac8c',
  'hu:shared-curl:drive=none': '751a01d9700cd9e73235ec7ac4cfc4c86c3e4545ef23f110d7a1a01eb24bbcb3',
  'hu:shared-curl:drive=set': 'eecf3aa6046c955cf58f8073b02a6f3d876e0cbe76d629e74241d7c03f77c068',
  'hu:shared-helper:drive=none': '7f81f155210299a1664661ca56c0d389b66de89ee51046615ec8e7239eb0cf71',
  'hu:shared-helper:drive=set': '56bb41c86645e2e61fc5d1cb0f8756f4ecacd5b82ae9760d9bde9ba13f5df39d',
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
        expect(p).toContain(t.split(tmpRoot).join('<ROOT>') + '\n\nOutput ONLY the markdown content, no code fences.')
      }
    }
  })

  it('the variants differ where the inputs differ (the matrix is not degenerate)', async () => {
    const a = await promptFor('hu', 'own-helper', '')
    expect(await promptFor('hu', 'own-helper', 'DRIVEFOLDER123')).toContain('drive/folders/DRIVEFOLDER123')
    expect(a).not.toContain('drive/folders/')
    expect(await promptFor('hu', 'shared-curl', '')).toContain('curl -s -X POST')
    expect(a).toContain('marveen-api.sh message AGENT_NAME agent-a')
    expect(await promptFor('en', 'own-helper', '')).toContain('## Fleet rules (UNBREAKABLE')
    expect(await promptFor('hu', 'own-curl', '')).toContain('agents/own-curl/.dashboard-token')
    expect(await promptFor('hu', 'shared-curl', '')).not.toContain('agents/shared-curl/.dashboard-token')
  })
})
