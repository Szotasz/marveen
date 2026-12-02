import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

// NOTIFYESCAPE1201: notify.sh sends parse_mode=HTML to the Bot API, but most
// callers pass plain text. A raw "&", "<" or ">" in a message (a process name,
// a path, a commit subject) is rejected by Telegram and the alert is lost behind
// || true. Default behaviour is now to escape those three characters before
// sending; callers that already build escaped HTML pass --html and get the old
// passthrough. Contract pinned here:
//   - plain call: & < > are HTML-escaped before the wire
//   - --html call: text is passed through unchanged
//   - --html with no message: usage + exit 1
// "Visszarontás piros":
//   (a) remove escaping -> case 1 fails (raw & reaches the wire)
//   (b) replace & last instead of first -> case 1 fails (&lt; double-escapes to &amp;lt;)
const ROOT = join(__dirname, '..', '..')
const SCRIPT = join(ROOT, 'scripts', 'notify.sh')
const CHAN_TOKEN = '987654321:CHANNELTOKENCHANNELTOKEN_abc'

let stage: string

function run(...args: string[]) {
  const scriptsDir = join(stage, 'scripts')
  mkdirSync(join(scriptsDir, 'lib'), { recursive: true })
  const scriptCopy = join(scriptsDir, 'notify.sh')
  execFileSync('/bin/cp', [SCRIPT, scriptCopy])
  execFileSync('/bin/cp', [join(ROOT, 'scripts', 'lib', 'send-telegram.sh'), join(scriptsDir, 'lib', 'send-telegram.sh')])
  execFileSync('/bin/cp', [join(ROOT, 'scripts', 'lib', 'owner-chat.sh'), join(scriptsDir, 'lib', 'owner-chat.sh')])
  const chanDir = join(stage, '.claude', 'channels', 'telegram')
  mkdirSync(chanDir, { recursive: true })
  writeFileSync(join(chanDir, '.env'), `TELEGRAM_BOT_TOKEN=${CHAN_TOKEN}\n`)
  writeFileSync(join(stage, '.env'), `TELEGRAM_BOT_TOKEN=placeholder\nALLOWED_CHAT_ID=42\nMAIN_AGENT_ID=mainbot\n`)
  const binDir = join(stage, 'bin')
  mkdirSync(binDir, { recursive: true })
  const argsFile = join(stage, 'curl-args')
  rmSync(argsFile, { force: true })
  writeFileSync(join(binDir, 'curl'),
    `#!/bin/bash\nprintf '%s\\n' "$@" >> "${argsFile}"\ncat >> "${argsFile}"\nprintf '%s' '{"ok":true,"result":{"message_id":1}}'\n`)
  chmodSync(join(binDir, 'curl'), 0o755)
  const r = spawnSync('/bin/bash', [scriptCopy, ...args], {
    env: { PATH: `${binDir}:${dirname(process.execPath)}:/usr/bin:/bin`, VITEST: '1', HOME: join(stage, 'home') },
    encoding: 'utf-8',
  })
  const sent = existsSync(argsFile) ? readFileSync(argsFile, 'utf-8') : ''
  return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? ''), sent }
}

beforeEach(() => { stage = mkdtempSync(join(tmpdir(), 'notify-escape-')) })
afterEach(() => { rmSync(stage, { recursive: true, force: true }) })

describe('notify.sh HTML escape (NOTIFYESCAPE1201)', () => {
  it('plain call: & < > are escaped; order correct so & is not double-escaped', () => {
    const r = run('hello & world <tag> end')
    expect(r.status).toBe(0)
    // Escaped forms must reach the wire
    expect(r.sent).toContain('&amp;')
    expect(r.sent).toContain('&lt;')
    expect(r.sent).toContain('&gt;')
    // Raw special characters must not reach the wire
    // (the curl stub records --data-urlencode "text=..." before URL-encoding)
    expect(r.sent).not.toMatch(/text=.*[^&]&[^a-z]/)  // raw & not followed by entity name
    // "visszarontás (b)": if & is replaced last, &lt; becomes &amp;lt; — that must not happen
    expect(r.sent).not.toContain('&amp;lt;')
    expect(r.sent).not.toContain('&amp;gt;')
  })

  it('--html flag: text is passed through unchanged, no escaping', () => {
    const r = run('--html', 'already &amp; escaped &lt;tag&gt;')
    expect(r.status).toBe(0)
    // The pre-escaped entities must survive as-is
    expect(r.sent).toContain('&amp;')
    expect(r.sent).toContain('&lt;')
    expect(r.sent).toContain('&gt;')
    // Double-escaping must not occur: &amp; must not become &amp;amp;
    expect(r.sent).not.toContain('&amp;amp;')
  })

  it('--html with no message: usage line and exit 1', () => {
    const r = run('--html')
    expect(r.status).not.toBe(0)
    expect(r.out).toMatch(/[Hh]asznalat|usage/i)
    expect(r.sent).toBe('')
  })
})
