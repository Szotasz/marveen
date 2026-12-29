// ALERTVARMAIL1228: owner notifications that wait for the Gromzo channel for more than an hour are said in one e-mail to
// the owner, at most one in 24 hours. The letter holds a count only, never a text or a sender. It goes through the
// support mailbox's own sender (scripts/support-mail/send.py), which reads the password from the vault and checks the
// e-mail level itself; a refusal there means no letter. The recipient is SUPPORT_OWNER_CC, from the .env file only.
// Not set (the default): no letter, and the log says so.
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROJECT_ROOT, STORE_DIR } from './config.js'
import { readEnvFile } from './env.js'
import { logger } from './logger.js'
import { waitingOwnerAlertTimes } from './notify.js'
import { isTestRun } from './test-run-marker.js'
import { approvalTextLang } from './web/agent-text-lang.js'
import { atomicWriteFileSync } from './web/atomic-write.js'

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
export const WAITING_ALERT_MAIL_STATE_FILE = 'waiting-alert-mail.json'

/** 'failed': surely nothing went out. 'unsure': it may have. */
export type MailOutcome = 'sent' | 'failed' | 'unsure'
interface MailState { at: number; state: 'trying' | MailOutcome }

export interface WaitingAlertMailDeps {
  /** When each waiting notification began to wait; null: this install has no Gromzo route. */
  times: () => Promise<number[] | null>
  env: () => Record<string, string>
  send: (to: string, subject: string, body: string) => Promise<MailOutcome>
  lang: () => 'hu' | 'en'
  now: () => number
}

const SETTINGS = ['SUPPORT_OWNER_CC', 'SUPPORT_MAILBOX', 'SUPPORT_VAULT_KEY'] as const
const defaults: WaitingAlertMailDeps = {
  times: waitingOwnerAlertTimes,
  env: () => readEnvFile([...SETTINGS]),
  send: sendWithSupportMailbox,
  lang: () => approvalTextLang(),
  now: () => Date.now(),
}

/** One plain address; anything else (a list, a display name, an option) is no recipient. */
function ownerAddress(env: Record<string, string>): string | null {
  const v = (env['SUPPORT_OWNER_CC'] ?? '').trim()
  return /^[^\s,;<>"'@-][^\s,;<>"'@]*@[^\s,;<>"'@]+$/.test(v) ? v : null
}

export function waitingAlertMailText(count: number, lang: 'hu' | 'en'): { subject: string; body: string } {
  if (lang === 'en') {
    return {
      subject: 'Notifications waiting in Marveen',
      body: `${count} notification${count === 1 ? ' has' : 's have'} been waiting for more than an hour, because we cannot deliver ${count === 1 ? 'it' : 'them'} in Gromzo right now. ` +
        `You will get ${count === 1 ? 'it' : 'them'} as soon as it works again. We send at most one such letter a day.`,
    }
  }
  return {
    subject: 'Várakozó értesítések a Marveenben',
    body: `${count} értesítés több mint egy órája vár, mert most nem tudjuk kézbesíteni a Gromzóban. ` +
      `Amint helyreáll, ${count === 1 ? 'megkapod' : 'megkapod őket'}. Naponta legfeljebb egy ilyen levelet küldünk.`,
  }
}

/** What a finished run of the sender says. Only what surely ended before the letter was handed over is 'failed'. */
export function mailOutcome(code: number | string | null, stdout: string, stderr: string): MailOutcome {
  if (/^SENT from /m.test(stdout)) return 'sent'
  if (code === 'ENOENT' || code === 'EACCES') return 'failed' // it never started
  if (code === 2 || code === 3) return 'failed' // bad arguments, or refused by its own checks
  // An exception: before the letter is handed over nothing went out. The connection's end can raise after it did.
  if (code === 1 && stderr.includes('Traceback') && !/send_message|sendmail|__exit__/.test(stderr)) return 'failed'
  return 'unsure'
}

function sendWithSupportMailbox(to: string, subject: string, body: string): Promise<MailOutcome> {
  if (isTestRun()) return Promise.resolve('failed') // a test never mails the owner
  const script = join(PROJECT_ROOT, 'scripts', 'support-mail', 'send.py')
  return new Promise((resolve) => {
    execFile('python3', [script, '--to', to, '--no-owner-cc', '--subject', subject, '--body', body],
      { timeout: 3 * 60 * 1000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        const code = err ? (err.code ?? null) : 0
        const outcome = mailOutcome(code, stdout, stderr)
        // The sender's output can name the address, so only the code is logged.
        if (outcome !== 'sent') logger.warn({ code, outcome }, 'waiting-alert mail: the support mailbox sender did not confirm the letter')
        resolve(outcome)
      })
  })
}

const statePath = (): string => join(STORE_DIR, WAITING_ALERT_MAIL_STATE_FILE)
function writeState(s: MailState): void {
  atomicWriteFileSync(statePath(), JSON.stringify({ at: new Date(s.at).toISOString(), state: s.state }) + '\n', { mode: 0o600 })
}
/** Null: no letter yet. A file that says nothing usable counts as a letter of now: never two for one broken file. */
function readState(now: number): MailState | null {
  if (!existsSync(statePath())) return null
  try {
    const v = JSON.parse(readFileSync(statePath(), 'utf-8')) as { at?: unknown; state?: unknown }
    const at = typeof v.at === 'string' ? Date.parse(v.at) : NaN
    if (at <= now && (v.state === 'trying' || v.state === 'sent' || v.state === 'failed' || v.state === 'unsure')) return { at, state: v.state }
  } catch { /* below */ }
  const s: MailState = { at: now, state: 'unsure' }
  writeState(s)
  return s
}

let busy = false
let settingsNoted = false
let unsetNotedAt = 0

/** One look, every minute. Exported for the tests. */
export async function waitingAlertMailTick(over: Partial<WaitingAlertMailDeps> = {}): Promise<void> {
  if (busy) return
  busy = true
  try {
    const deps = { ...defaults, ...over }
    const times = await deps.times()
    if (times === null) return
    const env = deps.env()
    const to = ownerAddress(env)
    const set = (key: string): boolean => Boolean(process.env[key] || env[key])
    const ready = to !== null && set('SUPPORT_MAILBOX') && set('SUPPORT_VAULT_KEY')
    const settings = { ownerAddress: to !== null, mailbox: set('SUPPORT_MAILBOX'), vaultKey: set('SUPPORT_VAULT_KEY') }
    if (!settingsNoted) {
      settingsNoted = true
      logger.info(settings, `waiting-alert mail: ${ready ? 'ready' : 'OFF, a setting is missing (SUPPORT_OWNER_CC, SUPPORT_MAILBOX, SUPPORT_VAULT_KEY)'}`)
    }
    const now = deps.now()
    const waiting = times.filter((at) => now - at > HOUR_MS).length
    if (waiting === 0) return
    if (!ready) {
      if (now - unsetNotedAt < DAY_MS) return
      unsetNotedAt = now
      logger.error({ waiting, ...settings }, 'waiting-alert mail NOT sent: notifications wait for over an hour, and a setting is missing')
      return
    }
    const last = readState(now)
    if (last && now - last.at < (last.state === 'failed' ? HOUR_MS : DAY_MS)) return
    // Before the letter: a restart meanwhile finds 'trying', and sends no second one.
    writeState({ at: now, state: 'trying' })
    const { subject, body } = waitingAlertMailText(waiting, deps.lang())
    const outcome = await deps.send(to, subject, body)
    writeState({ at: now, state: outcome })
    if (outcome === 'sent') logger.warn({ waiting }, 'waiting-alert mail sent: notifications wait for the Gromzo channel for over an hour')
    else logger.error({ waiting, outcome }, `waiting-alert mail ${outcome === 'failed' ? 'NOT sent; tried again in an hour' : 'may not have gone out; none is sent for a day'}`)
  } catch (err) {
    logger.warn({ err }, 'waiting-alert mail: the check failed')
  } finally {
    busy = false
  }
}

/** Test seam: a new process. */
export function resetWaitingAlertMailForTests(): void {
  busy = false
  settingsNoted = false
  unsetNotedAt = 0
}

export function startWaitingAlertMail(): NodeJS.Timeout {
  return setInterval(() => { void waitingAlertMailTick() }, 60_000)
}
