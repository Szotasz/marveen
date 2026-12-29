// The filler of a vault web login (VAULTLOGIN1112). It runs in the DASHBOARD process: it attaches to the calling
// agent's own browser over CDP (127.0.0.1), opens a new tab, checks the origin, types the username, the optional extra
// field (a company id) and the password, submits, classifies the result, clears any password field (and the extra
// field) still on the page, and closes the tab unless a second factor is waiting for the owner. The password reaches the page only here: never an argv, a log line, a response or
// the agent's process.
//
// The limit, stated (owner decision A, Samu 83561): the agent's own browser tool can read the page while the password
// is in the field: from the fill to the clearing right after the submit (the first request the submit sends, at most
// SUBMIT_GRACE_MS). The guarantee is that the model does not get the password through its own path; it is not absolute.
//
// Errors are never passed on: a Playwright error message can quote what it was doing, so every failure is reduced to
// an outcome here, and only the outcome leaves this module.
import type { Browser, ElementHandle, Frame, Locator, Page } from 'playwright-core'
import type { LoginOutcome } from './vault-web-logins.js'

export interface FillRequest {
  cdpEndpoint: string
  origin: string
  /** The page opened first: the entry's start URL, login page or origin root (navigationTarget). It MAY be on another
   *  origin (VAULTSTARTURL1209); nothing is typed unless the redirects from it end on `origin`. */
  loginUrl: string
  username: string
  password: string
  /** The username field, when the entry names one. On a page that shows the password field but not this one the outcome
   *  is 'no-user-field', nothing typed (ISSUE3756WEBLOGIN1222). Unset: a guess, and a form without a match is allowed. */
  userSelector?: string | null
  passSelector?: string | null
  /** An optional third field of the same form (a company id): typed into the frame of the username, before the
   *  password. A selector that matches nothing visible there is 'no-form'. */
  extra?: { selector: string; value: string } | null
  /** Upper bound for the whole attempt. */
  timeoutMs?: number
}

export interface FillResult {
  outcome: LoginOutcome
  /** Whether the password reached the page: set right before the fill of the password field (VAULTFILLLOCK1130),
   *  which also covers the Enter after it. A non-success after it locks the entry (VAULTUNKNOWNLOCK1129): a second try
   *  could lock the account on the site, or type the password again into a page that already took it. */
  submitted: boolean
  /** What the page showed after the submit, for the log (VAULTFALSESUCCESS1211). Flags and an origin only: never a
   *  URL path or query, a field value or page text. Absent when the attempt ended before the submit. */
  seen?: AfterSubmitSeen
}

/** The signals the result after the submit was judged on. */
export interface AfterSubmitSeen {
  /** The top page's origin after the submit. */
  origin: string | null
  /** The top page's URL (without its fragment) differs from the one the password was submitted on. */
  navigated: boolean
  /** A visible password field is still on the page, in any frame (one in a frame of another origin too). */
  passwordField: boolean
  /** A second factor or a captcha is shown. */
  secondFactor: boolean
  /** The page names a failed login (LOGIN_FAILED_TEXT), or an error element / ERROR_TEXT next to a password field. */
  failureText: boolean
  /** A visible link or button whose whole text is a sign-in word: the page is a signed-out one. */
  signInControl: boolean
  /** A start page on another origin was given, and the top page is back on it. null: no such start page. */
  backOnStart: boolean | null
}

/**
 * Whether the dashboard runs with DEBUG set at all. Playwright's debug log (DEBUG=pw:*, *, pw*, ...) writes the typed
 * text to stderr, and the debug package's pattern language is not imitated here: any non-empty DEBUG refuses the run
 * (Samu 83645, Dani #3071 B2). A live dashboard has no reason to run with DEBUG.
 */
export function playwrightDebugOn(debug: string | undefined): boolean {
  return (debug ?? '').trim() !== ''
}

/**
 * The request a submit sends: a page load, or a non-GET XHR/fetch (a form POST, an XHR login). A favicon, an image or a
 * beacon is not one (Dani #3071): emptying the field on those would hand a slower script handler an empty password.
 */
export function isSubmitRequest(resourceType: string, method: string): boolean {
  return resourceType === 'document' || ((resourceType === 'xhr' || resourceType === 'fetch') && method !== 'GET')
}

/** How long the filler waits after the submit for the submit's request before it empties the field. */
export const SUBMIT_GRACE_MS = 300
/** How long a frame may take to answer when its fields are emptied. */
const CLEAR_LIMIT_MS = 1000
/** The time before the second look at a page that wrote a value back. */
const CLEAR_RECHECK_MS = 500
/** How long a start page on another origin may take to redirect to the entry's origin (VAULTSTARTURL1209). */
export const START_REDIRECT_WAIT_MS = 10_000
/** How long the login form may take to RENDER after the first load before it is treated as absent (VAULTFIELDWAIT1211):
 *  an Okta/OIDC widget on a page such as Ingram shows its fields several seconds after domcontentloaded. */
export const FIELD_WAIT_MS = 12_000
const PASSWORD_SELECTOR = 'input[type="password"]'
const USERNAME_SELECTOR = [
  'input[autocomplete="username"]',
  'input[type="email"]',
  'input[name*="user" i]',
  'input[name*="email" i]',
  'input[name*="login" i]',
  'input[id*="user" i]',
  'input[id*="email" i]',
  'input[type="text"]',
].join(', ')
const OTP_SELECTOR = [
  'input[autocomplete="one-time-code"]',
  'input[name*="otp" i]',
  'input[name*="totp" i]',
  'input[id*="otp" i]',
  'input[name*="2fa" i]',
  'iframe[src*="recaptcha"]',
  'iframe[src*="hcaptcha"]',
  'iframe[src*="challenges.cloudflare.com"]',
].join(', ')
const OTP_TEXT = /two[- ]factor|2fa|verification code|security code|one[- ]time|ellenőrző kód|biztonsági kód|hitelesítő kód|kétlépcsős|captcha/i
// A post-password interstitial that still needs the owner to act but shows neither a password field nor an OTP input,
// so classifyAfterSubmit would otherwise read it as a finished login and close the tab too early (measured on
// login.microsoftonline.com, Kutato 2026-12-06): a push/number-match approval ("open your Authenticator app and enter
// the number") and the "Stay signed in?" (KMSI) prompt. Treated as a second factor: the tab is kept open so the owner
// can approve on the phone and the agent can click through, and a cool-down (not a lock) guards a re-fill.
const CONTINUE_TEXT = /stay signed in|keep me signed in|bejelentkezve (szeretne|kíván) maradni|maradjon bejelentkezve|approve (the |this )?(sign[- ]?in|request)|open (your |the )?(microsoft )?authenticator|enter the number shown|number shown in|tap the number|hagyja jóvá a bejelentkezési|nyissa meg (a |az )?(microsoft )?authenticator/i
const ERROR_TEXT = /incorrect|invalid|wrong|failed|not match|hibás|helytelen|érvénytelen|nem megfelelő|sikertelen/i

function originOf(url: string): string | null {
  try { return new URL(url).origin } catch { return null }
}

/** The first VISIBLE match in the frame, or null. */
async function firstVisible(frame: Frame, selector: string): Promise<Locator | null> {
  const all = frame.locator(selector)
  const n = Math.min(await all.count().catch(() => 0), 20)
  for (let i = 0; i < n; i++) {
    const l = all.nth(i)
    if (await l.isVisible().catch(() => false)) return l
  }
  return null
}

/**
 * Where the password field is, judged by frame origin: a field in a frame of the entry's origin (the top page, or a
 * same-origin frame) is usable; a field only in a frame of another origin is refused, never filled.
 */
async function findPasswordField(page: Page, origin: string, selector: string): Promise<{ field: Locator; frame: Frame } | 'foreign' | null> {
  let foreign = false
  for (const frame of page.frames()) {
    const field = await firstVisible(frame, selector)
    if (!field) continue
    if (originOf(frame.url()) === origin) return { field, frame }
    foreign = true
  }
  return foreign ? 'foreign' : null
}

/**
 * Runs in the page: empties the fields and tells whether any of them held a value (a flag, never the value). Not a
 * fill(''): that waits until the field is visible and editable. The empty value goes in through the prototype's setter
 * and an input event follows, so a page that keeps the value in a state of its own (React) takes the empty one over.
 */
const emptyInPage = (found: Node | Node[]): boolean => {
  let held = false
  for (const item of [found].flat()) {
    // A fill on a label types into its control.
    const el = item instanceof HTMLLabelElement ? item.control : item
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) || el.value === '') continue
    held = true
    const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, '')
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }
  return held
}

/** The page's answer, or null when it fails or does not come within CLEAR_LIMIT_MS (a page that holds its thread). */
function answerOf(asked: Promise<boolean>): Promise<boolean | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), CLEAR_LIMIT_MS)
    asked.catch(() => null).then((v) => { clearTimeout(timer); resolve(v) })
  })
}

/**
 * Empty every password field of the page, in every frame at once, and the fields the filler typed into (one may not be
 * a password field any more, or not in the document). True when a value may have been there until now: a field held one,
 * or a frame of the entry's origin did not answer. Never throws.
 */
async function clearFields(page: Page, typedInto: ElementHandle[], origin: string): Promise<boolean> {
  const held = await Promise.all([
    ...page.frames().map(async (f) => await answerOf(f.locator(PASSWORD_SELECTOR).evaluateAll(emptyInPage)) ?? (!f.isDetached() && originOf(f.url()) === origin)),
    // No answer here: the field's document is gone, or its frame did not answer above either.
    ...typedInto.map(async (h) => await answerOf(h.evaluate(emptyInPage)) ?? false),
  ])
  return held.includes(true)
}

/** After the first clearing: whether the fields are still empty. A page that wrote the value back gets one more look. */
async function stayedEmpty(page: Page, typedInto: ElementHandle[], origin: string): Promise<boolean> {
  if (!await clearFields(page, typedInto, origin)) return true
  await page.waitForTimeout(CLEAR_RECHECK_MS).catch(() => undefined)
  return !await clearFields(page, typedInto, origin)
}

async function settle(page: Page, ms: number): Promise<void> {
  await page.waitForLoadState('domcontentloaded', { timeout: ms }).catch(() => undefined)
  await page.waitForTimeout(Math.min(ms, 1500)).catch(() => undefined)
}

/**
 * Wait, within the budget, for the login form to appear: a usable (same-origin) password field (a one-step form), a
 * refused ('foreign') password field, or a username field in the top frame (a two-step form). Returns the first of
 * these seen; {} if the budget runs out with none. The origin gates downstream decide as before -- this only waits.
 * VAULTORIGINRECHECK1229: the wait is long (FIELD_WAIT_MS), and a page may leave the entry's origin during it (a late
 * script redirect). Then it stops at once with `left`: the top frame's username field would be another origin's.
 */
async function waitForFormField(
  page: Page, origin: string, passSelector: string, userSelector: string, budgetMs: number,
): Promise<{ pw?: { field: Locator; frame: Frame } | 'foreign'; user?: Locator; left?: true }> {
  const end = Date.now() + budgetMs
  for (;;) {
    if (originOf(page.url()) !== origin) return { left: true }
    const pw = await findPasswordField(page, origin, passSelector)
    if (pw) return { pw }
    const user = await firstVisible(page.mainFrame(), userSelector)
    if (user) return { user }
    if (page.isClosed() || Date.now() >= end) return {}
    await page.waitForTimeout(400).catch(() => undefined)
  }
}

/** Wait, within the budget, for a USABLE (same-origin) password field. Returns it, or 'foreign' if only a foreign one
 *  was ever seen, or null if none appeared. Used for the second view of a two-step login (the password may render late). */
async function waitForUsablePassword(
  page: Page, origin: string, passSelector: string, budgetMs: number,
): Promise<{ field: Locator; frame: Frame } | 'foreign' | null> {
  const end = Date.now() + budgetMs
  let last: 'foreign' | null = null
  for (;;) {
    const pw = await findPasswordField(page, origin, passSelector)
    if (pw && pw !== 'foreign') return pw
    if (pw === 'foreign') last = 'foreign'
    if (page.isClosed() || Date.now() >= end) return last
    await page.waitForTimeout(400).catch(() => undefined)
  }
}

async function secondFactorShown(page: Page, passSelector: string): Promise<boolean> {
  for (const frame of page.frames()) {
    if (await firstVisible(frame, OTP_SELECTOR)) return true
  }
  const text = await page.locator('body').innerText({ timeout: 2000 }).catch(() => '')
  if (OTP_TEXT.test(text)) return true
  // CONTINUE_TEXT only on a page WITHOUT a visible password field (Ábel, #3574 review 6390054584): an ordinary login
  // form's "Keep me signed in" checkbox matches the same words, and a wrong password answered with that form again
  // must stay wrong (which locks the entry), not turn into 2fa (a cool-down after which it is typed in again).
  if (!CONTINUE_TEXT.test(text)) return false
  for (const frame of page.frames()) {
    if (await firstVisible(frame, passSelector)) return false
  }
  return true
}

// VAULTFALSESUCCESS1211: words a page uses for a login that did not go through, after the form is gone: a failed sign-in,
// a wrong credential, a denied or expired request. Whole phrases, not single words: a signed-in page may well say
// "error" or "hiba" somewhere (a menu, a counter). Hungarian with and without accents.
export const LOGIN_FAILED_TEXT = new RegExp([
  'bejelentkez[eé]si hiba', 'bel[eé]p[eé]si hiba', 'sikertelen (?:bejelentkez|bel[eé]p|azonos[ií]t)',
  'nem siker[uü]lt (?:a )?(?:bejelentkez|bel[eé]p|azonos[ií]t)', 'hib[aá]s (?:felhaszn[aá]l|jelsz[oó]|azonos[ií]t)',
  '[eé]rv[eé]nytelen (?:felhaszn[aá]l|jelsz[oó]|azonos[ií]t|munkamenet|k[eé]r[eé]s)', 'helytelen (?:felhaszn[aá]l|jelsz[oó])',
  'lej[aá]rt (?:a )?munkamenet', 'hozz[aá]f[eé]r[eé]s megtagadva',
  '(?:login|log[- ]?in|sign[- ]?in|authentication) (?:failed|error|unsuccessful|was unsuccessful)',
  '(?:invalid|incorrect|wrong) (?:user ?name|username|e-?mail|password|credentials|login)',
  "(?:could not|couldn't|cannot|can't|unable to) (?:sign|log) (?:you )?(?:in|on)", 'trouble signing you in',
  'access[_ ]denied', 'session (?:has )?expired', 'AADB2C\\d{4,}',
].join('|'), 'i')
/**
 * The text of a sign-in control: a signed-out page shows one, a signed-in page does not. The control's text STARTS with a
 * sign-in word that ends there ("Belépés", "Belépés Ügyfélkapuval", "Bejelentkezés / Regisztráció", "Log in with ..."),
 * and the next word is not one of a signed-in page's own login links ("Login history", "Belépés előzmények").
 * "Bejelentkezési napló" or "Belépési adatok" do not match: the word does not end after the sign-in word.
 */
export const SIGN_IN_CONTROL_TEXT = /^(?:bejelentkez[eé]s|bel[eé]p[eé]s|bejelentkezem|bel[eé]pek|sign[- ]?in|log[- ]?in)(?=$|[\s/|:·,.-])(?![\s/|:·,.-]*(?:history|activity|settings|details|records|log|attempts?|el[oő]zm[eé]ny|napl[oó]|adat|be[aá]ll[ií]t|id[oő]pont)[a-zA-ZÀ-ž]*(?:\s|$))/i

async function signInControlShown(page: Page): Promise<boolean> {
  const controls = page.locator('a, button, input[type="submit"], input[type="button"], [role="button"]')
  const n = Math.min(await controls.count().catch(() => 0), 200)
  for (let i = 0; i < n; i++) {
    const c = controls.nth(i)
    const text = ((await c.innerText({ timeout: 500 }).catch(() => '')) || (await c.getAttribute('value', { timeout: 500 }).catch(() => '')) || '').trim()
    if (text && SIGN_IN_CONTROL_TEXT.test(text) && await c.isVisible().catch(() => false)) return true
  }
  return false
}

const withoutHash = (u: string): string => u.replace(/#.*$/, '')

/**
 * The result after the submit. success only for a VERIFIED login: no visible password field in any frame, no second
 * factor, no words of a failed login, and no sign-in control (a signed-out page). A password field with an error next to
 * it is wrong; anything else is unknown (which locks the entry after a submit). Whether the page left the submit URL and
 * whether it came back to a start page on another origin are reported in `seen`, not required: a same-origin login and
 * a start page that only redirects to the login are both ordinary working logins.
 */
async function classifyAfterSubmit(page: Page, origin: string, passSelector: string, submitUrl: string, startOrigin: string | null): Promise<{ outcome: LoginOutcome; seen: AfterSubmitSeen }> {
  const seen: AfterSubmitSeen = { origin: null, navigated: false, passwordField: false, secondFactor: false, failureText: false, signInControl: false, backOnStart: null }
  if (page.isClosed()) return { outcome: 'unknown', seen }
  const url = page.url()
  const top = originOf(url)
  seen.origin = top
  seen.navigated = withoutHash(url) !== withoutHash(submitUrl)
  if (startOrigin !== null) seen.backOnStart = top === startOrigin
  const pw = await findPasswordField(page, top ?? origin, passSelector)
  // Any visible password field counts, the one in a frame of another origin too (Dani #3475): a page that still asks for
  // a password somewhere has not confirmed the login.
  seen.passwordField = pw !== null
  seen.secondFactor = await secondFactorShown(page, passSelector)
  if (seen.secondFactor) return { outcome: '2fa', seen }
  const text = await page.locator('body').innerText({ timeout: 2000 }).catch(() => '')
  const title = await page.title().catch(() => '')
  if (seen.passwordField) {
    const alert = await page.locator('[role="alert"], .error, .alert-danger, .invalid-feedback').first().isVisible().catch(() => false)
    seen.failureText = alert || ERROR_TEXT.test(text) || LOGIN_FAILED_TEXT.test(text)
    return { outcome: seen.failureText ? 'wrong' : 'unknown', seen }
  }
  seen.failureText = LOGIN_FAILED_TEXT.test(text) || LOGIN_FAILED_TEXT.test(title)
  seen.signInControl = await signInControlShown(page)
  // backOnStart is logged, not required: a start page on another origin may be only a redirector to the login, after
  // which the site's own pages are on the entry's origin (VAULTSTARTURL1209).
  const verified = !seen.failureText && !seen.signInControl
  return { outcome: verified ? 'success' : 'unknown', seen }
}

/** Attach, fill, submit, classify, clear. The browser connection is dropped at the end; the browser keeps running. */
export async function fillWebLogin(req: FillRequest, connect?: (endpoint: string, timeoutMs: number) => Promise<Browser>): Promise<FillResult> {
  const deadline = Date.now() + (req.timeoutMs ?? 45_000)
  const left = (): number => Math.max(1000, deadline - Date.now())
  const passSelector = req.passSelector || PASSWORD_SELECTOR
  const userSelector = req.userSelector || USERNAME_SELECTOR
  let submitted = false
  // VAULTFILLLOCK1130 (Dani 87245): once the password (or the extra value) is in the field, a page that leaves its
  // origin on input (or a frame that goes away during the fill) may already have taken it. Every outcome from here on
  // reports submitted, so a failure locks the entry instead of a cool-down after which the next try types it in again.
  let typed = false
  const result = (outcome: LoginOutcome): FillResult => ({ outcome, submitted: submitted || typed })

  // Any DEBUG at all: Playwright's own debug log would write the typed text to the dashboard's stderr.
  if (playwrightDebugOn(process.env.DEBUG)) return result('browser-unavailable')

  let browser: Browser
  try {
    const doConnect = connect ?? (async (endpoint: string, timeout: number) => (await import('playwright-core')).chromium.connectOverCDP(endpoint, { timeout }))
    browser = await doConnect(req.cdpEndpoint, Math.min(left(), 15_000))
  } catch {
    return result('browser-unavailable')
  }

  let page: Page | null = null
  let keepOpen = false
  // The password field and the extra field once a value is in them, to be emptied after the submit and on every exit.
  const typedInto: ElementHandle[] = []
  /**
   * Find the extra field in the frame and type its value: 'ok', 'no-form' when it is not there, 'origin-mismatch' when
   * the frame or the top page has left the entry's origin. The same gate as the password's, right before the value is
   * typed (Szotasz #3379): a page that navigated on the username's input would otherwise get the value in another
   * origin's document. The field is bound as an element handle, so the fill cannot land in a document loaded later.
   * From the fill on, every outcome reports submitted: a page that leaves on this input may already have the value.
   */
  const fillExtra = async (pg: Page, frame: Frame): Promise<'ok' | 'no-form' | 'origin-mismatch'> => {
    if (!req.extra) return 'ok'
    const l = await firstVisible(frame, req.extra.selector)
    const h = l ? await l.elementHandle({ timeout: left() }) : null
    if (!h) return 'no-form'
    if (originOf(frame.url()) !== req.origin || originOf(pg.url()) !== req.origin) return 'origin-mismatch'
    typedInto.push(h)
    typed = true
    await h.fill(req.extra.value, { timeout: left() })
    return 'ok'
  }
  /**
   * VAULTORIGINRECHECK1229: type the username into THIS document of the frame, right after a last origin check. The
   * form wait before it is long, so the gate after the load is not enough: a late redirect to another origin that shows
   * a username field of its own would otherwise get the username. The field is bound as an element handle BEFORE the
   * check, so a navigation that commits between the check and the fill makes the fill throw (the handle belongs to the
   * old document) instead of landing in the new one.
   */
  const fillUsername = async (pg: Page, frame: Frame, l: Locator): Promise<'ok' | 'no-form' | 'origin-mismatch'> => {
    const h = await l.elementHandle({ timeout: left() }).catch(() => null)
    if (!h) return 'no-form'
    if (originOf(frame.url()) !== req.origin || originOf(pg.url()) !== req.origin) return 'origin-mismatch'
    await h.fill(req.username, { timeout: left() })
    return 'ok'
  }
  try {
    const context = browser.contexts()[0] ?? await browser.newContext()
    page = await context.newPage()
    await page.goto(req.loginUrl, { waitUntil: 'domcontentloaded', timeout: left() })
    // VAULTSTARTURL1209: a start page on another origin (an OIDC app) may reach the entry's origin by a script redirect
    // after its first load. Wait a bounded time for the top page to arrive there; the gate below decides as before.
    if (originOf(req.loginUrl) !== req.origin) {
      await page.waitForURL((u) => u.origin === req.origin, { waitUntil: 'domcontentloaded', timeout: Math.min(left(), START_REDIRECT_WAIT_MS) }).catch(() => undefined)
    }
    await settle(page, Math.min(left(), 3000))
    // ORIGIN GATE: the top page, after every redirect, must be the entry's exact origin (a start page on another origin
    // that did not lead here is origin-mismatch, nothing typed).
    if (originOf(page.url()) !== req.origin) return result('origin-mismatch')

    // The form may render several seconds after the first load (an Okta/OIDC widget, as on Ingram): wait for a password
    // field (one-step) or a username field (two-step) to appear, within the attempt's deadline (VAULTFIELDWAIT1211).
    const form = await waitForFormField(page, req.origin, passSelector, userSelector, Math.min(left(), FIELD_WAIT_MS))
    // VAULTORIGINRECHECK1229: the page left the entry's origin while the form was awaited.
    if (form.left || originOf(page.url()) !== req.origin) return result('origin-mismatch')
    let pw = form.pw ?? null
    if (pw === 'foreign') return result('origin-mismatch')
    if (pw === null) {
      // A two-step login: the username first, then the password on the next view.
      const user = form.user ?? null
      if (!user) return result('no-form')
      // The extra field goes with the username step; a form that asks for it only with the password gets it there.
      const extraOnFirst = req.extra ? await firstVisible(page.mainFrame(), req.extra.selector) !== null : false
      const un = await fillUsername(page, page.mainFrame(), user)
      if (un !== 'ok') return result(un)
      if (extraOnFirst) {
        const ex = await fillExtra(page, page.mainFrame())
        if (ex !== 'ok') return result(ex)
      }
      if (originOf(page.url()) !== req.origin) return result('origin-mismatch')
      await user.press('Enter', { timeout: left() })
      await settle(page, Math.min(left(), 5000))
      if (originOf(page.url()) !== req.origin) return result('origin-mismatch')
      if (await secondFactorShown(page, passSelector)) {
        // The extra value may have been typed by now: the tab stays open only without it.
        keepOpen = !typed || await stayedEmpty(page, typedInto, req.origin)
        return result(keepOpen ? '2fa' : 'unknown')
      }
      // The password step may also render slowly after the username is submitted.
      pw = await waitForUsablePassword(page, req.origin, passSelector, Math.min(left(), FIELD_WAIT_MS))
      if (pw === 'foreign') return result('origin-mismatch')
      if (pw === null) return result('no-form')
      if (req.extra && !extraOnFirst) {
        const ex = await fillExtra(page, pw.frame)
        if (ex !== 'ok') return result(ex)
      }
    } else {
      // The extra field must be there before anything is typed: a form without it is not this entry's form.
      if (req.extra && !await firstVisible(pw.frame, req.extra.selector)) return result('no-form')
      const user = await firstVisible(pw.frame, userSelector)
      // A field the entry names must be there: without it the site would get the password with an empty username.
      if (!user && req.userSelector) return result('no-user-field')
      if (user) {
        const un = await fillUsername(page, pw.frame, user)
        if (un !== 'ok') return result(un)
      }
      const ex = await fillExtra(page, pw.frame)
      if (ex !== 'ok') return result(ex)
    }
    // The last check before the password goes in: the field's frame is still on the entry's origin.
    if (originOf(pw.frame.url()) !== req.origin || originOf(page.url()) !== req.origin) return result('origin-mismatch')
    // The submit is bound to THIS field of THIS document (an element handle, not a locator that would find a field again
    // in whatever document the frame holds next), and the origin is checked once more AFTER the fill: a page that
    // navigates on input could otherwise take the Enter to another origin (VAULTLOGINFOLLOW1123 N3, Dani #3071).
    const field = await pw.field.elementHandle({ timeout: left() })
    if (!field) return result('no-form')
    typedInto.push(field)
    typed = true
    await field.fill(req.password, { timeout: left() })
    if (originOf(pw.frame.url()) !== req.origin || originOf(page.url()) !== req.origin) return result('origin-mismatch')
    // The field is emptied right after the submit, before any settling (Samu #3071 M1): a submit that does not
    // navigate (a wrong password on a script-driven page, client validation, an XHR login) would otherwise leave the
    // value in the page for the whole settle. A native submit and a script handler have sent the value by the time the
    // submit's request leaves (isSubmitRequest); without one, SUBMIT_GRACE_MS bounds the wait.
    const submitUrl = page.url()
    const firstRequest = page.waitForEvent('request', { predicate: (r) => isSubmitRequest(r.resourceType(), r.method()), timeout: SUBMIT_GRACE_MS }).catch(() => null)
    submitted = true
    await field.press('Enter', { timeout: left() })
    await firstRequest
    if (!page.isClosed()) await clearFields(page, typedInto, req.origin)
    await settle(page, Math.min(left(), 8000))
    const startOrigin = originOf(req.loginUrl)
    const judged = await classifyAfterSubmit(page, req.origin, passSelector, submitUrl, startOrigin !== null && startOrigin !== req.origin ? startOrigin : null)
    if (judged.outcome === '2fa') {
      // The tab stays open for the owner only with empty fields; otherwise it is closed and the entry locks (unknown).
      keepOpen = await stayedEmpty(page, typedInto, req.origin)
      if (!keepOpen) judged.outcome = 'unknown'
    }
    return { ...result(judged.outcome), seen: judged.seen }
  } catch {
    // A page that leaves on a typed value makes the next call throw when the new page arrives between two origin checks
    // (LOGINFILLERFLAKY1223): the same mismatch as those checks report. A page that did not load has no http address.
    if (typed && page && /^https?:/.test(page.url()) && originOf(page.url()) !== req.origin) return result('origin-mismatch')
    // An error after the fill or the submit reports submitted (typed or submitted stays true): the caller locks on it.
    return result('unknown')
  } finally {
    if (page && !page.isClosed()) {
      await clearFields(page, typedInto, req.origin)
      if (!keepOpen) await page.close().catch(() => undefined)
    }
    // Dropping the CDP connection does not stop a browser we attached to.
    await browser.close().catch(() => undefined)
  }
}
