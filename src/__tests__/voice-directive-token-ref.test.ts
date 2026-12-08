// VOICETOKENLEAK1101: buildTtsDirective's text is injected into the agent's prompt, so it
// reaches the pane and the transcript. The dashboard token VALUE must never be in it.
// COMTEXHELPER1205: nor the token file: the command is the helper's tts verb, which reads the token itself (a
// sub-agent's gate refuses a command that names store/.dashboard-token).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'

const state = vi.hoisted(() => ({ storeDir: '' }))

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  get STORE_DIR() { return state.storeDir },
}))

const { buildTtsDirective } = await import('../web/voice-directive.js')

// A probe value, not a real token: if it shows up in the directive, the value leaked.
const PROBE_TOKEN = 'probe-token-VOICETOKENLEAK1101-0123456789abcdef'
const OPTS = { chatId: '12345', agentId: 'kodi', voiceModel: 'eleven_v3' }

describe('buildTtsDirective never embeds the dashboard token value', () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'voicetok-'))
    // A space and a single quote in the path: the reference must survive shell quoting.
    state.storeDir = join(root, "st ore'dir")
    execFileSync('mkdir', ['-p', state.storeDir])
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('the directive contains neither the token nor the token file', () => {
    writeFileSync(join(state.storeDir, '.dashboard-token'), `${PROBE_TOKEN}\n`)
    const d = buildTtsDirective(OPTS)
    expect(d).not.toBeNull()
    expect(d).not.toContain(PROBE_TOKEN)
    expect(d).not.toContain('0123456789abcdef')
    expect(d).not.toContain('.dashboard-token')
    expect(d).not.toContain('$(cat ')
    expect(d).toContain(' tts kodi 12345 ')
  })

  it('a missing token file gives no directive', () => {
    expect(buildTtsDirective(OPTS)).toBeNull()
  })

  it('an empty token file gives no directive, as before', () => {
    writeFileSync(join(state.storeDir, '.dashboard-token'), '  \n')
    expect(buildTtsDirective(OPTS)).toBeNull()
  })

  // After a timeout the voice may already have gone out, so the directive says not to rerun. The words it names are
  // the helper's own: its timeout branch exits 3 with "did not answer".
  it('the directive says not to rerun after the helper timed out, in the helper\'s own words', () => {
    writeFileSync(join(state.storeDir, '.dashboard-token'), `${PROBE_TOKEN}\n`)
    const d = buildTtsDirective(OPTS)!
    expect(d).toContain('Ha a parancs 3-as kóddal és "did not answer" üzenettel lép ki, NE futtasd újra')
    const helper = readFileSync(join(import.meta.dirname, '..', '..', 'scripts', 'lib', 'marveen_api.py'), 'utf-8')
    expect(helper).toMatch(/did not answer in \{wait_s\} s; read back before you retry a write\.', file=sys\.stderr\)\n\s+return 3/)
  })
})
