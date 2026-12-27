// The setting_change proposals about ONE web login (key VAULT_PROGRAM_LOGIN), approved on the owner's Gromzo app:
//   on:     the entry gets a login program (vault-program-login.ts), and the install's switch is turned on with it;
//   off:    the entry's program is removed, and the switch is turned off when no other entry has one;
//   unlock: the lock after a wrong or an unclear login is lifted.
// The site, the agents and the last result on the card are read by the server. The plan is worked out at the filing and
// again at the approval, and it is written only when it is still the one the owner was shown. None of the three can
// change a password, a username or the list of agents.
import { getDb } from '../db.js'
import { APP_TZ } from '../config.js'
import { clearOverride, setOverride } from '../settings-store.js'
import { canonicalJson } from './agent-create-spec.js'
import { isRequesterName } from './permission-change-spec.js'
import { normalizeLoginProgram, programLoginEnabled, readCheckedProgram, type LoginProgram } from './vault-program-login.js'
import { busyWebLogins, getWebLogin, listWebLogins, setWebLoginProgram, unlockWebLoginAsSeen } from './vault-web-logins.js'

export const PROGRAM_LOGIN_KEY = 'VAULT_PROGRAM_LOGIN'

interface Common { key: typeof PROGRAM_LOGIN_KEY; entry: string; origin: string; requested_by: string }
/** replaces: the sha256 of the program the entry has now, '' for none. turns_on: the switch is off now. wakes: the sites
 *  of the other entries whose stored program the switch brings back with it. */
export interface ProgramOnSpec extends Common { op: 'on'; agents: string[]; program: LoginProgram; replaces: string; turns_on: boolean; wakes: string[] }
/** removes: the sha256 of the program taken off. turns_off: no other entry has a program, so the switch goes off too. */
export interface ProgramOffSpec extends Common { op: 'off'; removes: string; turns_off: boolean }
/** The lock and the attempt behind it, as shown to the owner. */
export interface UnlockSpec extends Common { op: 'unlock'; agents: string[]; locked_at: number; last_result: string; last_attempt_at: number }
export type WebLoginChangeSpec = ProgramOnSpec | ProgramOffSpec | UnlockSpec

const FIELDS: Record<string, string> = {
  on: 'agents,entry,key,op,origin,program,replaces,requested_by,turns_on,wakes',
  off: 'entry,key,op,origin,removes,requested_by,turns_off',
  unlock: 'agents,entry,key,last_attempt_at,last_result,locked_at,op,origin,requested_by',
}
const ENTRY_RX = /^[a-z0-9][a-z0-9-]{0,63}$/
const SHA_RX = /^[0-9a-f]{64}$/
/** One printable line: nothing in it can start a new line of the card or turn its text around. */
const ONE_LINE_RX = /^[^\p{C}\p{Zl}\p{Zp}]+$/u
const isOrigin = (v: unknown): v is string => typeof v === 'string' && /^https?:\/\/[\x21-\x7e]{1,300}$/.test(v)
const isTime =(v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0
const isAgents = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every((a) => typeof a === 'string' && isRequesterName(a))

/** The first problem of a spec's content; null when it may be filed or applied. */
export function webLoginChangeProblem(s: Record<string, unknown>): string | null {
  const fields = typeof s.op === 'string' && Object.hasOwn(FIELDS, s.op) ? FIELDS[s.op] : null
  if (fields === null) return 'op must be on, off or unlock'
  if (Object.keys(s).sort().join(',') !== fields) return `spec must have exactly ${fields}`
  if (typeof s.entry !== 'string' || !ENTRY_RX.test(s.entry)) return 'entry must be one web login id'
  if (!isOrigin(s.origin)) return 'origin must be a web origin'
  if (!isRequesterName(s.requested_by)) return 'requested_by must be an agent name'
  if (s.op !== 'off' && !isAgents(s.agents)) return 'agents must list at least one agent name'
  if (s.op === 'on') {
    const p = normalizeLoginProgram(s.program)
    if (!p || !ONE_LINE_RX.test(p.path)) return 'program must have exactly path (a full, printable path), sha256, args, wrongCode and notSentCode (two different exit codes, 1 to 125, notSentCode not 1 or 2)'
    if (typeof s.replaces !== 'string' || (s.replaces !== '' && !SHA_RX.test(s.replaces))) return 'replaces must be empty or a sha256'
    if (typeof s.turns_on !== 'boolean') return 'turns_on must be a boolean'
    return Array.isArray(s.wakes) && s.wakes.every(isOrigin) && (s.turns_on || s.wakes.length === 0) ? null : 'wakes must list web origins, and only with turns_on'
  }
  if (s.op === 'off') {
    if (typeof s.removes !== 'string' || !SHA_RX.test(s.removes)) return 'removes must be a sha256'
    return typeof s.turns_off === 'boolean' ? null : 'turns_off must be a boolean'
  }
  if (typeof s.last_result !== 'string' || !/^[a-z0-9-]{1,40}$/.test(s.last_result)) return 'last_result must be a login outcome'
  return isTime(s.locked_at) && isTime(s.last_attempt_at) ? null : 'locked_at and last_attempt_at must be times'
}

export type WebLoginPlan = { ok: true; spec: WebLoginChangeSpec } | { ok: false; code: string; message: string }

/** What an op on an entry means now. entry, op and program come from the requester, everything else from the server. */
export function planWebLoginChange(op: WebLoginChangeSpec['op'], entryId: string, program: LoginProgram | null, requestedBy: string): WebLoginPlan {
  const no = (code: string, message: string): WebLoginPlan => ({ ok: false, code, message })
  if ((process.env[PROGRAM_LOGIN_KEY] ?? '').trim() !== '' && op !== 'unlock') return no('env_overrides', `${PROGRAM_LOGIN_KEY} is set in the dashboard's own environment; only the owner changes that.`)
  const e = getWebLogin(entryId)
  if (!e) return no('unknown_entry', 'There is no such web login.')
  const common = { key: PROGRAM_LOGIN_KEY, entry: e.id, origin: e.origin, requested_by: requestedBy } as const
  if (op === 'on') {
    if (!program) return no('program_missing', 'on needs a program.')
    if (e.allowedAgents.length === 0) return no('no_agent', 'No agent is allowed on this web login, so nobody could use the program.')
    if (e.extraSelector !== null) return no('extra_field', 'This web login has a third field; a program gets a username and a password only.')
    if (!readCheckedProgram(program)) return no('program_refused', 'The program is not a file of the server\'s user with this sha256 that nobody else can write.')
    if (programLoginEnabled() && e.program && canonicalJson(e.program) === canonicalJson(program)) return no('no_change', 'The web login has this program already, and login programs are on.')
    const turnsOn = !programLoginEnabled()
    const wakes = turnsOn ? listWebLogins().filter((o) => o.id !== e.id && o.program !== null).map((o) => o.origin).sort() : []
    return { ok: true, spec: { ...common, op, agents: [...e.allowedAgents].sort(), program, replaces: e.program?.sha256 ?? '', turns_on: turnsOn, wakes } }
  }
  if (op === 'off') {
    if (!e.program) return no('no_change', 'The web login has no program.')
    const others = listWebLogins().some((o) => o.id !== e.id && o.program !== null)
    return { ok: true, spec: { ...common, op, removes: e.program.sha256, turns_off: programLoginEnabled() && !others } }
  }
  if (busyWebLogins.has(e.id)) return no('busy', 'A login on this entry is running now.')
  if (e.lockedAt === null) return no('no_change', 'The web login is not locked.')
  if (e.allowedAgents.length === 0) return no('no_agent', 'No agent is allowed on this web login.')
  if (e.lastResult === null || e.lastAttemptAt === null) return no('owner_session_only', 'There is no attempt behind this lock; only the owner lifts it, on the dashboard.')
  return { ok: true, spec: { ...common, op, agents: [...e.allowedAgents].sort(), locked_at: e.lockedAt, last_result: e.lastResult, last_attempt_at: e.lastAttemptAt } }
}

/** The plan worked out again at the approval, only when it is still what the owner was shown. */
export function replanWebLoginChange(s: WebLoginChangeSpec): { ok: true } | { ok: false; code: string } {
  const plan = planWebLoginChange(s.op, s.entry, s.op === 'on' ? s.program : null, s.requested_by)
  if (!plan.ok) return { ok: false, code: plan.code }
  return canonicalJson(plan.spec) === canonicalJson(s) ? { ok: true } : { ok: false, code: 'changed_since_filing' }
}

/** Writes an approved change: the entry and the switch together, or neither. Throws when nothing was written. */
export function applyWebLoginChange(s: WebLoginChangeSpec): void {
  getDb().transaction(() => {
    if (s.op === 'unlock') {
      if (busyWebLogins.has(s.entry) || !unlockWebLoginAsSeen(s.entry, s.locked_at, s.last_attempt_at, s.last_result)) throw new Error('the web login changed meanwhile')
      return
    }
    if (!setWebLoginProgram(s.entry, s.op === 'on' ? s.program : null)) throw new Error('the web login is gone')
    // The switch comes last: when its file cannot be written, the entry's change is rolled back.
    const r = s.op === 'on' ? (s.turns_on ? setOverride(PROGRAM_LOGIN_KEY, 'on') : { ok: true }) : s.turns_off ? clearOverride(PROGRAM_LOGIN_KEY) : { ok: true }
    if (!r.ok) throw new Error('error' in r && r.error ? r.error : 'the switch could not be written')
  })()
}

/** The change log's two values: the entry and what it had and has, never a username. */
export function webLoginChangeLog(s: WebLoginChangeSpec): { from: string; to: string } {
  if (s.op === 'unlock') return { from: `${s.entry}: locked`, to: `${s.entry}: unlocked` }
  const had = s.op === 'on' ? s.replaces : s.removes
  return {
    from: `${s.entry}: ${had ? `program ${had}` : 'no program'}${s.op === 'on' && s.turns_on ? '; switch off' : ''}`,
    to: s.op === 'on' ? `${s.entry}: program ${s.program.sha256}; switch on` : `${s.entry}: no program${s.turns_off ? '; switch off' : ''}`,
  }
}

/** Whether the entry is now as the change asked (the start-up sweep, after an interrupted run). */
export function isWebLoginChangeDone(s: WebLoginChangeSpec): boolean {
  const e = getWebLogin(s.entry)
  if (!e) return false
  if (s.op === 'unlock') return e.lockedAt === null
  if (s.op === 'off') return e.program === null && (!s.turns_off || !programLoginEnabled())
  return e.program !== null && canonicalJson(e.program) === canonicalJson(s.program) && programLoginEnabled()
}

// ---------------------------------------------------------------------------
// The owner's texts
// ---------------------------------------------------------------------------

export function webLoginChangeTitle(s: Pick<WebLoginChangeSpec, 'op'>, lang: 'hu' | 'en'): string {
  if (s.op === 'unlock') return lang === 'hu' ? 'Webes belépés feloldása' : 'Unlock a web login'
  if (s.op === 'off') return lang === 'hu' ? 'Belépés programmal: kikapcsolás' : 'Login by a program: turn off'
  return lang === 'hu' ? 'Belépés programmal: bekapcsolás' : 'Login by a program: turn on'
}

function lastResultWords(result: string, hu: boolean): string {
  if (result === 'wrong') return hu ? 'az oldal hibás jelszót jelzett' : 'the site said the password is wrong'
  return hu ? 'nem derült ki, sikerült-e a belépés' : 'it is not known whether the login succeeded'
}

const when = (sec: number, hu: boolean): string => new Intl.DateTimeFormat(hu ? 'hu-HU' : 'en-GB', { timeZone: APP_TZ, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(sec * 1000))

export function renderWebLoginChange(s: WebLoginChangeSpec, hash: string, hu: boolean): string {
  const by = hu ? `Kérte: ${s.requested_by} (nem ellenőrzött: a kérő nevét semmi nem igazolja).` : `Requested by: ${s.requested_by} (not verified: nothing confirms the requester).`
  const code = `${hu ? 'Ellenőrző kód' : 'Check code'}: ${hash.slice(0, 8)}`
  if (s.op === 'unlock') {
    const who = s.agents.join(', ')
    return [
      hu ? `Zárolt webes belépés feloldása: ${s.origin}` : `Unlock a locked web login: ${s.origin}`,
      by,
      hu ? `Miért zárolt: a legutóbbi próbálkozásnál (${when(s.last_attempt_at, hu)}) ${lastResultWords(s.last_result, hu)}.` : `Why it is locked: at the last attempt (${when(s.last_attempt_at, hu)}) ${lastResultWords(s.last_result, hu)}.`,
      hu ? `Ha jóváhagyod: ${who} újra megpróbálhat belépni, ugyanazzal a jelszóval.` : `If you approve: ${who} may try to log in again, with the same password.`,
      hu ? 'Mit kockáztatsz: ha a jelszó rossz, az oldal egy újabb hibás próbálkozást számol, és letilthatja a fiókodat. Ilyenkor előbb a jelszót javítsd a dashboard széfjében.' : 'What you risk: if the password is wrong, the site counts another failed attempt and may block your account. In that case correct the password in the vault of the dashboard first.',
      hu ? 'Ha a kérés óta új próbálkozás volt, ez a jóváhagyás nem old fel semmit.' : 'If there was a new attempt since this request, this approval unlocks nothing.',
      code,
    ].join('\n')
  }
  if (s.op === 'off') {
    return [
      hu ? `Programmal végzett belépés kikapcsolása: ${s.origin}` : `Turn off the login by a program: ${s.origin}`,
      by,
      hu ? 'Ha jóváhagyod: a szerver erre az oldalra többé nem lép be programmal. Egy már futó belépés még végigmegy.' : 'If you approve: the server no longer logs in to this site by a program. A login that is running already still ends.',
      ...(s.turns_off ? [hu ? 'Ezzel a programmal végzett belépés az egész rendszerben kikapcsol, mert más oldalhoz nincs program.' : 'With this, login by a program is turned off in the whole system, because no other site has a program.'] : []),
      hu ? 'A jelszó, a felhasználónév és az engedélyezett ügynökök listája nem változik.' : 'The password, the username and the list of allowed agents do not change.',
      hu ? 'Visszavonás: egy új Gromzo-kéréssel.' : 'To undo: with a new request in Gromzo.',
      code,
    ].join('\n')
  }
  const who = s.agents.join(', ')
  return [
    hu ? `Belépés programmal erre az oldalra: ${s.origin}` : `Login by a program to this site: ${s.origin}`,
    by,
    hu ? `Ha jóváhagyod: ${who} kérésére a szerver ezzel a programmal lép be, böngésző helyett. A jelszót a szerver adja át a programnak, az ügynök nem kapja meg.` : `If you approve: when ${who} asks, the server logs in with this program instead of a browser. The server hands the password to the program, the agent does not get it.`,
    ...(s.turns_on ? [hu ? 'Ezzel a programmal végzett belépés az egész rendszerben bekapcsol. Most ki van kapcsolva.' : 'With this, login by a program is turned on in the whole system. It is off now.'] : []),
    ...(s.wakes.length > 0 ? [hu ? `Figyelem: ezeknek az oldalaknak a régebben megadott programja is újra működni fog: ${s.wakes.join(', ')}` : `Note: the programs given earlier to these sites work again too: ${s.wakes.join(', ')}`] : []),
    ...(s.replaces !== '' ? [hu ? 'Ennek az oldalnak már van programja, ez lép a helyére.' : 'This site has a program already; this one takes its place.'] : []),
    hu ? 'Mit kockáztatsz: a program látja a jelszót, és a géped fájljait is eléri. Ezért csak pontosan ez a változata indulhat el: ha a fájl változik, új jóváhagyás kell.' : 'What you risk: the program sees the password and can reach the files of your computer. That is why only this exact version may start: if the file changes, a new approval is needed.',
    hu ? 'Hibás jelszó vagy nem egyértelmű eredmény után a belépés zárolódik, amíg fel nem oldod.' : 'After a wrong password or an unclear result the login is locked until you unlock it.',
    hu ? `A program hibakódjai: ${s.program.wrongCode} = az oldal hibás jelszót jelzett; ${s.program.notSentCode} = a jelszó nem ment el, ilyenkor a belépés nem zárolódik.` : `Exit codes of the program: ${s.program.wrongCode} = the site said the password is wrong; ${s.program.notSentCode} = the password was not sent, the login is not locked then.`,
    hu ? 'Visszavonás: bármikor, egy Gromzo-kéréssel vagy a dashboard széfjében.' : 'To undo: any time, with a request in Gromzo or in the vault of the dashboard.',
    `Program: ${s.program.path}`,
    `${hu ? 'Indítási szavak' : 'Arguments'}: ${s.program.args.length ? JSON.stringify(s.program.args) : (hu ? 'nincs' : 'none')}`,
    `${hu ? 'A program ujjlenyomata' : 'Fingerprint of the program'}: ${s.program.sha256}`,
    code,
  ].join('\n')
}

/** The message the main agent gets for an applied change. */
export function webLoginChangeAppliedMessage(approvalId: string, s: WebLoginChangeSpec): string {
  const head = `[setting_change alkalmazva] id:${approvalId} kulcs:${s.key}`
  if (s.op === 'unlock') return `${head}\nA gazda egy ellenőrzött Gromzo-eszközén feloldotta a zárolt webes belépést (${s.entry}). Egy új próbálkozás ugyanazzal a jelszóval megy.`
  if (s.op === 'off') return `${head}\nA gazda egy ellenőrzött Gromzo-eszközén kikapcsolta a programmal végzett belépést (${s.entry}).${s.turns_off ? ' A kapcsoló is kikapcsolt, mert más bejegyzésnek nincs programja.' : ''}`
  return `${head}\nA gazda egy ellenőrzött Gromzo-eszközén jóváhagyta a programmal végzett belépést (${s.entry}), és a szerver beállította. Csak az engedélyezett ügynök saját tokenjével indul.`
}
