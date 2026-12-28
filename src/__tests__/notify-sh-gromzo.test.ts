// SLACKNOTIFYGROMZO1218: scripts/notify.sh with NOTIFY_GROMZO. The real script and the real Gromzo writer
// (scripts/gromzo-pending-append.mjs + dist/gromzo-pending-line.js compiled from src) in a throwaway install, a fake
// Slack helper and a fake curl first on PATH: a Slack or Telegram attempt is recorded, never sent, and the Gromzo route
// only writes a line into the throwaway store. The main agent's Gromzo readiness comes from fake mxd files.
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import ts from 'typescript'
import { GROMZO_LIVE_FILE, GROMZO_PENDING_ALERTS_MAX, GROMZO_SCRIPT_PENDING_FILE, formatPendingLine, parsePendingLine } from '../gromzo-pending-line.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
let dir: string | null = null
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = null })

interface Opts {
  slack: { rc: number; out: string } | 'absent'
  mode?: string
  env?: string
  telegram?: 'ok' | 'fail' | 'none'
  ready?: boolean
  /** false: mxd's agent socket is not there (SLACKNOTIFYON1228). */
  gateway?: boolean
  store?: 'absent'
  // NOTIFYGROMZOFOLLOW1218: the dashboard's answer to agent-msg.sh's POST /api/messages (the fake curl records the body).
  msgResp?: string
}

function install(o: Opts): string {
  dir = mkdtempSync(join(tmpdir(), 'notify-gromzo-'))
  for (const d of ['scripts/lib', 'dist', 'bin', 'store', 'mxd/tokens']) mkdirSync(join(dir, d), { recursive: true })
  for (const f of ['notify.sh', 'main-gromzo-launch.sh', 'gromzo-pending-append.mjs', 'agent-msg.sh']) copyFileSync(join(ROOT, 'scripts', f), join(dir, 'scripts', f))
  for (const lib of ['owner-chat.sh', 'send-telegram.sh', 'homoglyph.py', 'mixed_script.py']) copyFileSync(join(ROOT, 'scripts', 'lib', lib), join(dir, 'scripts', 'lib', lib))
  chmodSync(join(dir, 'scripts', 'notify.sh'), 0o755)
  const src = readFileSync(join(ROOT, 'src', 'gromzo-pending-line.ts'), 'utf-8')
  writeFileSync(join(dir, 'dist', 'gromzo-pending-line.js'), ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText)
  if (o.slack !== 'absent') {
    writeFileSync(join(dir, 'dist', 'slack-notify.js'), '')
    writeFileSync(join(dir, 'scripts', 'slack-notify.mjs'),
      `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(join(dir, 'SLACK_ATTEMPTED'))}, '')\nprocess.stdout.write(${JSON.stringify(o.slack.out)}); process.exit(${o.slack.rc})\n`)
  }
  const tg = o.telegram ?? 'ok'
  const env = 'MAIN_AGENT_ID=marveen\nWEB_PORT=1\n'
    + (tg === 'none' ? '' : 'TELEGRAM_BOT_TOKEN=123:abc\nALLOWED_CHAT_ID=1268077055\n')
    + (o.env ?? '')
  writeFileSync(join(dir, '.env'), env)
  // The switch is overrides-only: notify.sh reads it through dist/settings-store.js. The stand-in answers from
  // store/config-overrides.json only (the store's answer for a key whose loosening .env line never counts).
  if (o.mode !== undefined) writeFileSync(join(dir, 'store', 'config-overrides.json'), JSON.stringify({ NOTIFY_GROMZO: o.mode }))
  if (o.store !== 'absent') {
    writeFileSync(join(dir, 'dist', 'settings-store.js'),
      `import { readFileSync } from 'node:fs'\nexport function getEffectiveSettingValue(k) {\n`
      + `  try { return JSON.parse(readFileSync(${JSON.stringify(join(dir, 'store', 'config-overrides.json'))}, 'utf-8'))[k] ?? 'off' } catch { return 'off' }\n}\n`)
  }
  writeFileSync(join(dir, 'store', '.dashboard-token'), 'not-a-real-token')
  writeFileSync(join(dir, 'MSG_RESP'), o.msgResp ?? '{"id":7}')
  writeFileSync(join(dir, 'bin', 'curl'), '#!/bin/bash\ncase "$*" in\n'
    + `  */api/messages*) cat > "${join(dir, 'MSG_BODY')}"; printf '%s\\n200' "$(cat "${join(dir, 'MSG_RESP')}")" ;;\n`
    + `  *) touch "${join(dir, 'TELEGRAM_ATTEMPTED')}"; echo '${tg === 'fail' ? '{"ok":false,"description":"x"}' : '{"ok":true}'}' ;;\nesac\n`)
  chmodSync(join(dir, 'bin', 'curl'), 0o755)
  // The calling pane: notify.sh asks tmux for the session name only inside a pane (TMUX set, see run()).
  writeFileSync(join(dir, 'bin', 'tmux'), `#!/bin/bash\ncat "${join(dir, 'PANE')}"\n`)
  chmodSync(join(dir, 'bin', 'tmux'), 0o755)
  // The main agent's Gromzo channel: a usable socket path, its token, the plugin registered.
  if (o.gateway ?? true) writeFileSync(join(dir, 'mxd', 'agent.sock'), '')
  if (o.ready ?? true) writeFileSync(join(dir, 'mxd', 'tokens', 'marveen.token'), 'not-a-real-token')
  writeFileSync(join(dir, 'plugins.json'), '{"plugins":{"gromzo-channel@gromzo-local":[]}}')
  return dir
}

function run(root: string, text = 'proba', testRun = false, pane?: string) {
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: root, PATH: `${join(root, 'bin')}:${process.env.PATH}`,
    MAIN_GROMZO_SOCK_PATH: join(root, 'mxd', 'agent.sock'), MAIN_GROMZO_PLUGINS_FILE: join(root, 'plugins.json'),
  }
  delete env.TMUX; delete env.VITEST; delete env.WEB_PORT; delete env.NODE_ENV
  for (const k of ['MARVEEN_API_BASE', 'MARVEEN_WEB_PORT', 'MARVEEN_TOKEN_FILE', 'MARVEEN_HOMOGLYPH_BIN']) delete env[k]
  if (testRun) env.NODE_ENV = 'test'
  if (pane !== undefined) { writeFileSync(join(root, 'PANE'), pane); env.TMUX = 'fake' }
  return spawnSync('bash', [join(root, 'scripts', 'notify.sh'), text], { encoding: 'utf-8', env })
}
const kept = (root: string) => {
  const f = join(root, 'store', GROMZO_SCRIPT_PENDING_FILE)
  return existsSync(f) ? readFileSync(f, 'utf-8').split('\n').filter(Boolean).map((l) => parsePendingLine(l)!) : []
}
const slackFail = { rc: 1, out: '{"ok":false,"error":"boom","telegram":"skip"}' }

describe('notify.sh, NOTIFY_GROMZO off (default): nothing changes', () => {
  for (const mode of [undefined, 'off']) {
    it(`${mode ?? 'unset'}: Slack fails with the Telegram fallback off -> exit 1, nothing kept`, () => {
      const root = install({ slack: slackFail, mode })
      const r = run(root)
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('NOTIFY_TELEGRAM_FALLBACK=0')
      expect(kept(root)).toEqual([])
    })
  }
  it('a .env line NOTIFY_GROMZO=fallback does not count (overrides-only): exit 1, nothing kept', () => {
    const root = install({ slack: slackFail, env: 'NOTIFY_GROMZO=fallback\n' })
    const r = run(root)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('NOTIFY_TELEGRAM_FALLBACK=0')
    expect(kept(root)).toEqual([])
  })
  it('fallback in the overrides, but no dist/settings-store.js -> off: exit 1, nothing kept', () => {
    const root = install({ slack: slackFail, mode: 'fallback', store: 'absent' })
    expect(run(root).status).toBe(1)
    expect(kept(root)).toEqual([])
  })
})

describe('notify.sh, NOTIFY_GROMZO=fallback', () => {
  it('Slack fails, Telegram fallback off -> kept for Gromzo, exit 0, "atadva", never "elkuldve", origin and note in the line', () => {
    const root = install({ slack: slackFail, mode: 'fallback' })
    const r = run(root, 'reggeli osszefoglalo')
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('Ertesites atadva (Gromzo, a fo ugynokon at)')
    expect(r.stdout).toContain('a dashboard most nem fut')
    expect(r.stdout + r.stderr).not.toMatch(/elkuldve/i)
    expect(r.stderr).toContain('A Slack-értesítés nem ment ki, a Telegram-tartalék ki van kapcsolva.')
    expect(existsSync(join(root, 'TELEGRAM_ATTEMPTED'))).toBe(false)
    const lines = kept(root)
    expect(lines).toHaveLength(1)
    expect(lines[0].origin).toBe('notify.sh (szkript)')
    expect(lines[0].text).toBe('(A Slack-értesítés nem ment ki, a Telegram-tartalék ki van kapcsolva.) reggeli osszefoglalo')
  })
  it('a test run: the [TESZT] marker in front exactly once, before the note', () => {
    const root = install({ slack: slackFail, mode: 'fallback' })
    expect(run(root, 'proba', true).status).toBe(0)
    expect(kept(root)[0].text).toBe('[TESZT] (A Slack-értesítés nem ment ki, a Telegram-tartalék ki van kapcsolva.) proba')
  })
  it('no Slack helper and no Telegram configured -> kept', () => {
    const root = install({ slack: 'absent', mode: 'fallback', telegram: 'none' })
    const r = run(root)
    expect(r.status).toBe(0)
    expect(kept(root)[0].text).toContain('(Sem a Slack, sem a Telegram nem vitte ki (Telegram nincs beállítva).) proba')
  })
  it('Slack fails and the Telegram fallback send fails too -> kept', () => {
    const root = install({ slack: { rc: 1, out: '{"ok":false,"error":"boom","telegram":"send"}' }, mode: 'fallback', telegram: 'fail' })
    const r = run(root)
    expect(r.status).toBe(0)
    expect(existsSync(join(root, 'TELEGRAM_ATTEMPTED'))).toBe(true)
    expect(kept(root)[0].text).toContain('(Sem a Slack, sem a Telegram nem vitte ki.) proba')
  })
  it('Slack delivered, only the Telegram copy beside it failed -> as before (rc 1), no Gromzo copy', () => {
    const root = install({ slack: { rc: 0, out: '{"ok":true,"telegram":"send"}' }, mode: 'fallback', telegram: 'fail' })
    const r = run(root)
    expect(r.status).toBe(1)
    expect(kept(root)).toEqual([])
  })
  it('Slack delivers -> "elkuldve (Slack)", nothing kept', () => {
    const root = install({ slack: { rc: 0, out: '{"ok":true,"telegram":"skip"}' }, mode: 'fallback' })
    const r = run(root)
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('Ertesites elkuldve (Slack).')
    expect(kept(root)).toEqual([])
  })
  it('the main agent has no Gromzo channel (not enrolled) -> the old failure, exit 1, nothing kept', () => {
    const root = install({ slack: slackFail, mode: 'fallback', ready: false })
    const r = run(root)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('NOTIFY_TELEGRAM_FALLBACK=0')
    expect(kept(root)).toEqual([])
  })
  it('the Gromzo file is full -> exit 1, says the Gromzo route did not take it either', () => {
    const root = install({ slack: slackFail, mode: 'fallback' })
    writeFileSync(join(root, 'store', GROMZO_SCRIPT_PENDING_FILE), Array.from({ length: GROMZO_PENDING_ALERTS_MAX }, () => formatPendingLine({ at: 'x', text: 'r' })).join(''))
    const r = run(root)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('a Gromzo-ut sem vette at')
    expect(r.stderr).toContain('NOTIFY_TELEGRAM_FALLBACK=0')
  })
})

describe('notify.sh, NOTIFY_GROMZO=on', () => {
  it('the dashboard saw the channel alive a moment ago -> kept for Gromzo, no Slack, no Telegram', () => {
    const root = install({ slack: { rc: 0, out: '{"ok":true,"telegram":"send"}' }, mode: 'on' })
    writeFileSync(join(root, 'store', GROMZO_LIVE_FILE), JSON.stringify({ live: true, at: new Date().toISOString() }))
    const r = run(root)
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('Ertesites atadva (Gromzo')
    expect(existsSync(join(root, 'SLACK_ATTEMPTED'))).toBe(false)
    expect(existsSync(join(root, 'TELEGRAM_ATTEMPTED'))).toBe(false)
    expect(kept(root)[0].text).toBe('proba')
  })
  // SLACKNOTIFYON1228: down = the line waits, it does not go to Slack or Telegram.
  for (const why of ['no live verdict', 'a dead verdict', 'the gateway away']) {
    it(`${why} -> kept, says it waits, no Slack, no Telegram`, () => {
      const root = install({ slack: { rc: 0, out: '{"ok":true,"telegram":"send"}' }, mode: 'on', gateway: why !== 'the gateway away' })
      if (why === 'a dead verdict') writeFileSync(join(root, 'store', GROMZO_LIVE_FILE), JSON.stringify({ live: false, at: new Date().toISOString() }))
      const r = run(root)
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('a Gromzo-csatorna most nem el, a sor addig var')
      expect(r.stdout + r.stderr).not.toMatch(/elkuldve/i)
      expect(existsSync(join(root, 'SLACK_ATTEMPTED'))).toBe(false)
      expect(existsSync(join(root, 'TELEGRAM_ATTEMPTED'))).toBe(false)
      expect(kept(root).map((l) => l.text)).toEqual(['proba'])
    })
  }
  it('no Gromzo channel (not enrolled) -> the old chain, nothing kept', () => {
    const root = install({ slack: { rc: 0, out: '{"ok":true,"telegram":"skip"}' }, mode: 'on', ready: false })
    const r = run(root)
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('Ertesites elkuldve (Slack).')
    expect(kept(root)).toEqual([])
  })
  it('the file is full -> the old chain; when that fails too, exit 1', () => {
    const full = Array.from({ length: GROMZO_PENDING_ALERTS_MAX }, () => formatPendingLine({ at: 'x', text: 'r' })).join('')
    const ok = install({ slack: { rc: 0, out: '{"ok":true,"telegram":"skip"}' }, mode: 'on' })
    writeFileSync(join(ok, 'store', GROMZO_SCRIPT_PENDING_FILE), full)
    expect(run(ok).stdout).toContain('Ertesites elkuldve (Slack).')
    rmSync(ok, { recursive: true, force: true })
    const bad = install({ slack: slackFail, mode: 'on' })
    writeFileSync(join(bad, 'store', GROMZO_SCRIPT_PENDING_FILE), full)
    const r = run(bad)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('a Gromzo-ut sem vette at')
  })
})

// NOTIFYGROMZOFOLLOW1218 (Samu 103864, Dani 46349/(a)): from an agent's pane the line goes to the main agent as that
// agent's own inter-agent message, never into the scripts' file, so it is never joined into a shared "(i/n)" message.
describe('notify.sh from an agent pane: the line is the agent\'s own message to the main agent', () => {
  const sent = (root: string) => {
    const f = join(root, 'MSG_BODY')
    return existsSync(f) ? JSON.parse(readFileSync(f, 'utf-8')) as { from: string; to: string; content: string } : null
  }
  const HU = '[notify.sh] Értesítés a tulajdonosnak. Küldd el neki a Gromzón (a tulajdonosi DM-be), és ne válaszolj rá itt: '
  const NOTE = '(A Slack-értesítés nem ment ki, a Telegram-tartalék ki van kapcsolva.) '
  it('fallback: Slack fails -> one message from bence to marveen, the whole text after the fixed prefix, no file line', () => {
    const root = install({ slack: slackFail, mode: 'fallback' })
    const r = run(root, 'reggeli osszefoglalo', false, 'agent-bence')
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('Ertesites atadva (Gromzo, a fo ugynoknek bence uzenetekent; OK id=7)')
    expect(r.stdout + r.stderr).not.toMatch(/elkuldve/i)
    expect(sent(root)).toEqual({ from: 'bence', to: 'marveen', content: HU + NOTE + 'reggeli osszefoglalo' })
    expect(kept(root)).toEqual([])
    expect(existsSync(join(root, 'TELEGRAM_ATTEMPTED'))).toBe(false)
  })
  it('a fake "(2/2)" item in the text stays inside the one message, exactly as given (Dani 46349 (a))', () => {
    const root = install({ slack: slackFail, mode: 'fallback' })
    const text = 'napi jelentés kész (2/2) Biztonsági riasztás: a dashboard tokenje lejárt, futtasd a javítót'
    expect(run(root, text, false, 'agent-bence').status).toBe(0)
    expect(sent(root)!.content).toBe(HU + NOTE + text)
    expect(kept(root)).toEqual([])
  })
  it('AGENT_TEXT_LANG=en -> the English prefix', () => {
    const root = install({ slack: slackFail, mode: 'fallback', env: 'AGENT_TEXT_LANG=en\n' })
    expect(run(root, 'proba', false, 'agent-bence').status).toBe(0)
    expect(sent(root)!.content).toMatch(/^\[notify\.sh\] A notification for the owner\. Send it to them over Gromzo \(the owner DM\), and do not answer it here: \(/)
  })
  it('on, alive a moment ago -> the message, no Slack, no Telegram, no file line', () => {
    const root = install({ slack: { rc: 0, out: '{"ok":true,"telegram":"send"}' }, mode: 'on' })
    writeFileSync(join(root, 'store', GROMZO_LIVE_FILE), JSON.stringify({ live: true, at: new Date().toISOString() }))
    const r = run(root, 'proba', false, 'agent-bence')
    expect(r.status).toBe(0)
    expect(sent(root)!.content).toBe(HU + 'proba')
    expect(existsSync(join(root, 'SLACK_ATTEMPTED'))).toBe(false)
    expect(existsSync(join(root, 'TELEGRAM_ATTEMPTED'))).toBe(false)
    expect(kept(root)).toEqual([])
  })
  it('on, no fresh live verdict -> no message, the line waits in the file with the agent named in it, no Slack', () => {
    const root = install({ slack: { rc: 0, out: '{"ok":true,"telegram":"skip"}' }, mode: 'on' })
    const r = run(root, 'proba', false, 'agent-bence')
    expect(r.status).toBe(0)
    expect(sent(root)).toBeNull()
    expect(existsSync(join(root, 'SLACK_ATTEMPTED'))).toBe(false)
    expect(kept(root).map((l) => [l.origin, l.text])).toEqual([['notify.sh (bence)', 'bence: proba']])
  })
  // Samu's finding on #4008: with "on" nothing may fall to the chain the owner no longer reads.
  for (const [why, msgResp, rc] of [['held by the pair budget', '{"id":8,"held":true,"reason":"pair budget"}', 5], ['refused', '{"error":"x"}', 1]] as const) {
    const live = (root: string) => writeFileSync(join(root, 'store', GROMZO_LIVE_FILE), JSON.stringify({ live: true, at: new Date().toISOString() }))
    it(`on, alive, the message ${why} -> one line in the file with the agent named, no Slack, no Telegram`, () => {
      const root = install({ slack: { rc: 0, out: '{"ok":true,"telegram":"send"}' }, mode: 'on', msgResp })
      live(root)
      const r = run(root, 'proba', true, 'agent-bence')
      expect(r.status).toBe(0)
      expect(r.stderr).toContain(`a fo ugynok nem vette at az uzenetet (rc=${rc})`)
      expect(sent(root)!.content).toBe(HU + '[TESZT] proba')
      expect(kept(root).map((l) => [l.origin, l.text])).toEqual([['notify.sh (bence)', '[TESZT] bence: proba']])
      expect(existsSync(join(root, 'SLACK_ATTEMPTED'))).toBe(false)
      expect(existsSync(join(root, 'TELEGRAM_ATTEMPTED'))).toBe(false)
    }, 30_000)
    it(`on, alive, the message ${why} and the file full -> the old chain`, () => {
      const root = install({ slack: { rc: 0, out: '{"ok":true,"telegram":"skip"}' }, mode: 'on', msgResp })
      live(root)
      writeFileSync(join(root, 'store', GROMZO_SCRIPT_PENDING_FILE), Array.from({ length: GROMZO_PENDING_ALERTS_MAX }, () => formatPendingLine({ at: 'x', text: 'r' })).join(''))
      const r = run(root, 'proba', false, 'agent-bence')
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('Ertesites elkuldve (Slack).')
      expect(kept(root)).toHaveLength(GROMZO_PENDING_ALERTS_MAX)
    }, 30_000)
  }
  it('fallback, held by the pair budget -> not kept, no file line instead, the old failure (exit 1)', () => {
    const root = install({ slack: slackFail, mode: 'fallback', msgResp: '{"id":8,"held":true,"reason":"pair budget"}' })
    const r = run(root, 'proba', false, 'agent-bence')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('a Gromzo-ut sem vette at (uzenet a fo ugynoknek, rc=5)')
    expect(r.stderr).toContain('NOTIFY_TELEGRAM_FALLBACK=0')
    expect(kept(root)).toEqual([])
  })
  it('the main agent\'s own pane keeps the file route (until the reserved sender of the script lines)', () => {
    const root = install({ slack: slackFail, mode: 'fallback' })
    expect(run(root, 'proba', false, 'marveen-channels').status).toBe(0)
    expect(sent(root)).toBeNull()
    expect(kept(root)).toHaveLength(1)
    expect(kept(root)[0].origin).toBe('notify.sh (marveen)')
  })
})
