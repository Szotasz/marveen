// ALERTVARMAIL1228: notifications that wait for the Gromzo channel for over an hour are said in one e-mail a day.
// - 59 minutes: no letter; 61: one; none again for 24 hours, a restart included; then one again.
// - The letter holds a count only, in the install's language, and goes to SUPPORT_OWNER_CC alone.
// - What surely did not go is tried again in an hour; what may have gone is not, that day.
// - No setting, or no Gromzo route: no letter; the log says which setting is missing, never its value.
// - The real sender is called with the owner's address and no copy; its output decides sent / failed / unsure.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const INSTALL = vi.hoisted(() => ({ root: '' }))
const LOG = vi.hoisted(() => ({ lines: [] as string[] }))
const SETTINGS = vi.hoisted(() => ({ v: {} as Record<string, string> }))
const EXEC = vi.hoisted(() => ({ calls: [] as { file: string; args: string[] }[] }))
vi.mock('node:child_process', async (orig) => {
  const a = await orig<typeof import('node:child_process')>()
  return { ...a, execFile: (file: string, args: string[]) => { EXEC.calls.push({ file, args }) } }
})
vi.mock('../settings-store.js', () => ({ getEffectiveSettingValue: (k: string) => SETTINGS.v[k] ?? '' }))
vi.mock('../web/main-gromzo-launch.js', async (orig) => {
  const a = await orig<typeof import('../web/main-gromzo-launch.js')>()
  return { ...a, mainGromzoPrimaryReady: () => true, mainGromzoGatewayDown: () => false }
})
vi.mock('../config.js', async (orig) => {
  const a = await orig<typeof import('../config.js')>()
  const { mkdtempSync: mk, mkdirSync: md } = await import('node:fs')
  const { tmpdir: td } = await import('node:os')
  const { join: j } = await import('node:path')
  INSTALL.root = mk(j(td(), 'waiting-mail-'))
  md(j(INSTALL.root, 'store'))
  return { ...a, CHANNEL_PROVIDER: 'telegram' as const, CHANNEL_TOKEN: '', CHANNEL_CHAT_ID: '', ALERT_CHAT_ID: '', STORE_DIR: j(INSTALL.root, 'store') }
})
vi.mock('../logger.js', async (orig) => {
  const a = await orig<typeof import('../logger.js')>()
  const wrap = Object.create(a.logger) as typeof a.logger
  for (const level of ['info', 'warn', 'error'] as const) {
    wrap[level] = ((...args: unknown[]) => { LOG.lines.push(`${level} ${args.map((x) => typeof x === 'string' ? x : JSON.stringify(x)).join(' ')}`) }) as never
  }
  return { ...a, logger: wrap }
})

const mail = await import('../waiting-alert-mail.js')
const notify = await import('../notify.js')
const fmt = await import('../gromzo-pending-line.js')
const MIN = 60_000
const HOUR = 60 * MIN
const T0 = Date.parse('2026-12-28T08:00:00Z')
const OWNER = 'owner@example.com'
const ENV = { SUPPORT_OWNER_CC: OWNER, SUPPORT_MAILBOX: 'box@example.com', SUPPORT_VAULT_KEY: 'box-key' }
const store = () => join(INSTALL.root, 'store')
const stateFile = () => join(store(), mail.WAITING_ALERT_MAIL_STATE_FILE)
const nodeFile = () => join(store(), fmt.GROMZO_PENDING_ALERTS_FILE)
const scriptFile = () => join(store(), fmt.GROMZO_SCRIPT_PENDING_FILE)

let sent: { to: string; subject: string; body: string }[] = []
let outcome: 'sent' | 'failed' | 'unsure' = 'sent'
/** One look at [now], with [ages] in ms waiting. */
const look = (now: number, ages: number[], over: Partial<Parameters<typeof mail.waitingAlertMailTick>[0] & object> = {}) => mail.waitingAlertMailTick({
  now: () => now, times: async () => ages.map((a) => now - a), env: () => ENV, lang: () => 'hu',
  send: async (to, subject, body) => { sent.push({ to, subject, body }); return outcome },
  ...over,
})

beforeEach(() => {
  mail.resetWaitingAlertMailForTests()
  sent = []; outcome = 'sent'; LOG.lines.length = 0; SETTINGS.v = {}; EXEC.calls.length = 0
  for (const f of [stateFile(), nodeFile(), scriptFile()]) for (const x of [f, `${f}.flushing`]) rmSync(x, { force: true })
})
afterAll(() => rmSync(INSTALL.root, { recursive: true, force: true }))

describe('when a letter goes', () => {
  it('not at 59 minutes nor at exactly an hour; at 61 minutes one, counting only what is over an hour', async () => {
    await look(T0, [59 * MIN, HOUR])
    expect(sent).toEqual([])
    expect(existsSync(stateFile())).toBe(false)
    await look(T0, [61 * MIN, 90 * MIN, 2 * MIN])
    expect(sent).toEqual([{ to: OWNER, subject: 'Várakozó értesítések a Marveenben',
      body: '2 értesítés több mint egy órája vár, mert most nem tudjuk kézbesíteni a Gromzóban. Amint helyreáll, megkapod őket. Naponta legfeljebb egy ilyen levelet küldünk.' }])
    expect(statSync(stateFile()).mode & 0o777).toBe(0o600)
  })
  it('none again for 24 hours, after a restart neither; then one again', async () => {
    await look(T0, [2 * HOUR])
    await look(T0 + 5 * HOUR, [7 * HOUR])
    mail.resetWaitingAlertMailForTests()
    await look(T0 + 24 * HOUR - 1, [26 * HOUR])
    expect(sent).toHaveLength(1)
    await look(T0 + 24 * HOUR, [26 * HOUR])
    expect(sent).toHaveLength(2)
  })
  it('a restart while a letter is on its way sends no second one', async () => {
    let during = ''
    await look(T0, [2 * HOUR], { send: async () => { during = readFileSync(stateFile(), 'utf-8'); throw new Error('the process ended') } })
    expect(JSON.parse(during)).toMatchObject({ state: 'trying' })
    mail.resetWaitingAlertMailForTests()
    await look(T0 + 2 * HOUR, [4 * HOUR])
    expect(sent).toEqual([])
  })
  it('two looks at once send one', async () => {
    let done!: () => void
    const first = look(T0, [2 * HOUR], { send: (to, subject, body) => new Promise((r) => { sent.push({ to, subject, body }); done = () => r('sent') }) })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    await look(T0 + 25 * HOUR, [27 * HOUR])
    expect(sent).toHaveLength(1)
    done()
    await first
  })
  it('surely not gone: again after an hour, not before; perhaps gone: not that day', async () => {
    outcome = 'failed'
    await look(T0, [2 * HOUR])
    await look(T0 + 59 * MIN, [3 * HOUR])
    expect(sent).toHaveLength(1)
    outcome = 'unsure'
    await look(T0 + HOUR, [3 * HOUR])
    expect(sent).toHaveLength(2)
    await look(T0 + 3 * HOUR, [5 * HOUR])
    expect(sent).toHaveLength(2)
  })
  it('a state file that says nothing usable, or a time to come, counts as a letter of now', async () => {
    for (const broken of ['not json', '{}', JSON.stringify({ at: new Date(T0 + 48 * HOUR).toISOString(), state: 'sent' })]) {
      writeFileSync(stateFile(), broken)
      await look(T0, [2 * HOUR])
      expect(sent, broken).toEqual([])
      expect(JSON.parse(readFileSync(stateFile(), 'utf-8'))).toEqual({ at: new Date(T0).toISOString(), state: 'unsure' })
    }
  })
  it('a state that cannot be written: no letter', async () => {
    rmSync(store(), { recursive: true })
    try {
      await look(T0, [2 * HOUR])
      expect(sent).toEqual([])
      expect(LOG.lines.some((l) => l.includes('the check failed'))).toBe(true)
    } finally {
      (await import('node:fs')).mkdirSync(store())
    }
  })
})

describe('the settings', () => {
  it('said once at the start, yes or no, never a value', async () => {
    await look(T0, [])
    await look(T0 + MIN, [])
    const said = LOG.lines.filter((l) => l.includes('waiting-alert mail'))
    expect(said).toHaveLength(1)
    expect(said[0]).toContain('{"ownerAddress":true,"mailbox":true,"vaultKey":true}')
    expect(LOG.lines.join('\n')).not.toMatch(/example\.com|box-key/)
  })
  for (const missing of ['SUPPORT_OWNER_CC', 'SUPPORT_MAILBOX', 'SUPPORT_VAULT_KEY'] as const) {
    it(`no ${missing}: no letter, one error line a day, no state file`, async () => {
      const env = () => ({ ...ENV, [missing]: '' })
      await look(T0, [2 * HOUR], { env })
      await look(T0 + MIN, [2 * HOUR], { env })
      expect(sent).toEqual([])
      expect(existsSync(stateFile())).toBe(false)
      expect(LOG.lines.filter((l) => l.startsWith('error') && l.includes('NOT sent'))).toHaveLength(1)
    })
  }
  it('only one plain address is a recipient', async () => {
    for (const bad of ['a@x.hu, b@x.hu', 'Owner <a@x.hu>', '--cc=a@x.hu', 'owner', 'a@b@x.hu', 'a@@x.hu', '@x.hu']) {
      await look(T0, [2 * HOUR], { env: () => ({ ...ENV, SUPPORT_OWNER_CC: bad }) })
      expect(sent, bad).toEqual([])
    }
    await look(T0, [2 * HOUR], { env: () => ({ ...ENV, SUPPORT_OWNER_CC: ' a.b-c+d@x.co.hu ' }) })
    expect(sent.map((s) => s.to)).toEqual(['a.b-c+d@x.co.hu'])
  })
  it('no Gromzo route on this install: nothing is said, read or sent', async () => {
    writeFileSync(nodeFile(), fmt.formatPendingLine({ at: new Date(T0 - 5 * HOUR).toISOString(), text: 'left over' }))
    await look(T0, [], { times: notify.waitingOwnerAlertTimes, env: () => { throw new Error('must not be read') } })
    expect(sent).toEqual([])
    expect(LOG.lines).toEqual([])
  })
})

describe('what waits', () => {
  it('both files, a taken one too, and the memory; no text in the letter; a line with no time is left out', async () => {
    SETTINGS.v = { NOTIFY_GROMZO: 'on' }
    const line = (hours: number, text: string) => fmt.formatPendingLine({ at: new Date(T0 - hours * HOUR).toISOString(), text })
    writeFileSync(nodeFile(), line(2, 'SECRET one') + 'broken\n' + fmt.formatPendingLine({ at: 'x', text: 'SECRET no time' }))
    writeFileSync(`${nodeFile()}.flushing`, line(3, 'SECRET two'))
    writeFileSync(scriptFile(), line(4, 'SECRET three') + line(0.5, 'SECRET young'))
    await look(T0, [], { times: notify.waitingOwnerAlertTimes })
    expect(sent).toHaveLength(1)
    expect(sent[0].body).toMatch(/^3 értesítés /)
    expect(JSON.stringify(sent)).not.toContain('SECRET')
    // the dashboard's own, held in memory
    SETTINGS.v = { NOTIFY_GROMZO: 'fallback' }
    for (const f of [nodeFile(), `${nodeFile()}.flushing`, scriptFile()]) rmSync(f, { force: true })
    notify.setOwnerRelaySink(() => true)
    notify.setGromzoPendingCheck(() => true)
    const before = Date.now()
    await notify.notifyOwner('own')
    const times = await notify.waitingOwnerAlertTimes()
    notify.setGromzoPendingCheck(null)
    notify.setOwnerRelaySink(null)
    if (notify.ownPendingAlertCount() === 1) {
      expect(times).toHaveLength(1)
      expect(times![0]).toBeGreaterThanOrEqual(before)
    } else {
      throw new Error(`the own alert is not in memory: ${notify.ownPendingAlertCount()}`)
    }
  })
  it('one, and the English letter', () => {
    expect(mail.waitingAlertMailText(1, 'hu').body).toBe('1 értesítés több mint egy órája vár, mert most nem tudjuk kézbesíteni a Gromzóban. Amint helyreáll, megkapod. Naponta legfeljebb egy ilyen levelet küldünk.')
    expect(mail.waitingAlertMailText(1, 'en').body).toContain('1 notification has been waiting for more than an hour, because we cannot deliver it in Gromzo right now.')
    expect(mail.waitingAlertMailText(3, 'en').body).toContain('3 notifications have been waiting')
  })
})

describe('the real sender', () => {
  it('is not run by a test', async () => {
    await mail.waitingAlertMailTick({ now: () => T0, times: async () => [T0 - 2 * HOUR], env: () => ENV, lang: () => 'hu' })
    expect(EXEC.calls).toEqual([])
    expect(JSON.parse(readFileSync(stateFile(), 'utf-8')).state).toBe('failed')
  })
  it('outside of one: the owner alone, no copy, the text as arguments', async () => {
    const saved = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV }
    delete process.env.VITEST
    process.env.NODE_ENV = 'production'
    try {
      void mail.waitingAlertMailTick({ now: () => T0, times: async () => [T0 - 2 * HOUR], env: () => ENV, lang: () => 'hu' })
      await vi.waitFor(() => expect(EXEC.calls).toHaveLength(1))
    } finally {
      process.env.VITEST = saved.VITEST
      process.env.NODE_ENV = saved.NODE_ENV
    }
    const { file, args } = EXEC.calls[0]
    expect(file).toBe('python3')
    expect(args[0]).toMatch(/scripts\/support-mail\/send\.py$/)
    expect(existsSync(args[0])).toBe(true)
    expect(args.slice(1)).toEqual(['--to', OWNER, '--no-owner-cc', '--subject', 'Várakozó értesítések a Marveenben', '--body', mail.waitingAlertMailText(1, 'hu').body])
  })
  it('sent, surely not sent, or not known', () => {
    const trace = (inner: string) => `Traceback (most recent call last):\n  File "send.py", line 389, in main\n    ${inner}\nOSError: x\n`
    expect(mail.mailOutcome(0, 'SENT from a to b CC NELKUL (--no-owner-cc)\n', '')).toBe('sent')
    expect(mail.mailOutcome(null, 'SENT from a to b\n', 'killed later')).toBe('sent')
    expect(mail.mailOutcome(3, '', 'KULDES MEGTAGADVA: ...')).toBe('failed')
    expect(mail.mailOutcome(2, '', 'usage')).toBe('failed')
    expect(mail.mailOutcome('ENOENT', '', '')).toBe('failed')
    expect(mail.mailOutcome(1, '', trace('pw = lib.password()'))).toBe('failed')
    expect(mail.mailOutcome(1, '', trace('s.login(lib.EMAIL, pw)'))).toBe('failed')
    expect(mail.mailOutcome(1, '', trace('s.send_message(msg, to_addrs=rcpts)'))).toBe('unsure')
    expect(mail.mailOutcome(1, '', trace('raise SMTPResponseException in __exit__'))).toBe('unsure')
    expect(mail.mailOutcome(null, '', '')).toBe('unsure')
    expect(mail.mailOutcome(0, '', '')).toBe('unsure')
  })
})
