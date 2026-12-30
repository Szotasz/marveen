// The filler of a vault web login (VAULTLOGIN1112). It runs in the DASHBOARD process: it attaches to the calling
// agent's own browser over CDP (127.0.0.1), opens a new tab, checks the origin, types the username, the optional extra
// field (a company id) and the password, submits, classifies the result, clears any password field (and the extra
// field) still on the page, and closes the tab unless a second factor is waiting for the owner. The password reaches the page only here: never an argv, a log line, a response or
// the agent's process.
//
// The limit, stated (owner decision A, Samu 83561): the agent's own browser tool can read the page while the password
// is in the field: from the fill to the clearing right after the submit (the first request the submit sends, at most
// SUBMIT_GRACE_MS after the Enter or the click; when that first request's body can be read and does not carry the
// password, until a request that does, VAULTSECRETREQ1228). Whatever the path, the clearing comes at most
// FILL_TO_CLEAR_MAX_MS after the fill starts (VAULTCLEARLIMIT1229), for a page that answers: a page that holds its own
// thread past that deadline is cleared again after the wait for the page load, before the wait for the redirect
// (VAULTCLEARRETRY1230). The guarantee is that the model does not get the password through its own path; it is not
// absolute.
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

/** How long the filler waits after the submit (the Enter, or the click) for the submit's request before it empties the
 *  field. The timer starts when the Enter or the click has actually been delivered (VAULTCLICKLIMIT1229). */
export const SUBMIT_GRACE_MS = 300
/** How long a frame may take to answer when its fields are emptied. */
const CLEAR_LIMIT_MS = 1000
/** The time before the second look at a page that wrote a value back. */
const CLEAR_RECHECK_MS = 500
/** VAULTENTERFIRST1229: the Enter is always the first submit. Only when the field has an unambiguous login button
 *  (findSubmitButton) does the filler watch the Enter's effect this long (a submit request, a page load or URL change,
 *  the form's own submit event) before it decides on the click. Without a button the plain SUBMIT_GRACE_MS applies. */
export const ENTER_WAIT_MS = 1_500
/** VAULTCLICKLIMIT1229: the click's own upper bound. A disabled or covered button makes Playwright wait for it to become
 *  clickable; this keeps that wait short instead of letting it eat the rest of the attempt. */
export const CLICK_LIMIT_MS = 2_000
/** VAULTCLEARLIMIT1229: the ONE upper bound from the start of the password fill to the clearing of the field, on every
 *  path (Enter only, Enter then click, a username-only pre-request, a hanging page). Every wait in between is cut to it,
 *  and a timer clears the fields when it runs out whatever the filler is doing at that moment. This includes the longer
 *  wait for the request that carries the password (VAULTSECRETREQ1228): there is no separate limit for it. The bound
 *  holds for a page that answers; one that holds its thread past it is cleared again later (VAULTCLEARRETRY1230). */
export const FILL_TO_CLEAR_MAX_MS = 5_000
/** The part of FILL_TO_CLEAR_MAX_MS kept for the clearing itself: the waits end this much earlier, so a page that
 *  answers at once has its fields empty within the bound. */
const CLEAR_SLACK_MS = 300

/**
 * Whether a request body carries the password: verbatim, URL-encoded (a form or a query-style body) or JSON-escaped.
 * Compared in memory only; neither the body nor the result is logged.
 */
export function carriesSecret(body: string | null | undefined, secret: string): boolean {
  if (!body || !secret) return false
  const enc = encodeURIComponent(secret)
  return body.includes(secret) || body.includes(enc) || body.includes(enc.replace(/%20/g, '+')) || body.includes(JSON.stringify(secret).slice(1, -1))
}
/** How long a start page on another origin may take to redirect to the entry's origin (VAULTSTARTURL1209). */
export const START_REDIRECT_WAIT_MS = 10_000
/** How long the login form may take to RENDER after the first load before it is treated as absent (VAULTFIELDWAIT1211):
 *  an Okta/OIDC widget on a page such as Ingram shows its fields several seconds after domcontentloaded. */
export const FIELD_WAIT_MS = 12_000
/** How long the post-submit redirect chain (e.g. an Okta SSO round-trip) may take to return to the entry's origin and
 *  settle before the result is classified (VAULTPOSTSUBMIT1211): classifying mid-redirect on the IdP's origin would
 *  read the IdP's own page and report a false unknown or a false success. */
export const POST_SUBMIT_WAIT_MS = 12_000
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
// VAULTSUBMITCLICK1217: some logins do not submit on Enter from the password field. Their button carries the handler
// (e.g. Ingram's IdpWidget: a "Bejelentkezés" button, no <form> that Enter would submit), so a press leaves the form in
// place and the result reads back as a false unknown. The text of a login/submit control, for the click after the Enter
// (VAULTENTERFIRST1229) on a page without a <form>.
const SUBMIT_TEXT = /sign ?in|log ?in|login|submit|continue|bejelentkez|belép|belepes|folytat/i
// VAULTSUBMITONE1229: a control that signs in through someone else ("Continue with Google", "Sign in with Microsoft",
// "Belépés Ügyfélkapuval", a passkey or SSO button) is never the field's own login button, whatever its type.
export const THIRD_PARTY_SIGN_IN_TEXT = /\b(?:with|using|via)\b(?!\s+(?:e-?mail|password|username|user name)\b)|google|facebook|apple|microsoft|github|gitlab|linkedin|twitter|amazon|yahoo|passkey|\bsso\b|single sign|ügyfélkapu|ugyfelkapu|\bkau\b/i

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

/** The page's answer; null when the call fails (its document is gone, for one); 'late' when it does not come within
 *  CLEAR_LIMIT_MS (a page that holds its thread). */
function answerOf(asked: Promise<boolean>): Promise<boolean | null | 'late'> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('late'), CLEAR_LIMIT_MS)
    asked.catch(() => null).then((v) => { clearTimeout(timer); resolve(v) })
  })
}

/**
 * Empty every password field of the page, in every frame at once, and the fields the filler typed into (one may not be
 * a password field any more, or not in the document). held: a value may have been there until now (a field held one,
 * or a frame of the entry's origin did not answer). late (VAULTCLEARRETRY1230): a frame of the entry's origin, or a
 * field the filler typed into, did not answer in time, so this clearing is not known to have happened. Never throws.
 */
async function sweepFields(page: Page, typedInto: ElementHandle[], origin: string): Promise<{ held: boolean; late: boolean }> {
  let late = false
  const held = await Promise.all([
    ...page.frames().map(async (f) => {
      const a = await answerOf(f.locator(PASSWORD_SELECTOR).evaluateAll(emptyInPage))
      if (typeof a === 'boolean') return a
      const ours = !f.isDetached() && originOf(f.url()) === origin
      if (a === 'late' && ours) late = true
      return ours
    }),
    // No answer here: the field's document is gone, or its frame did not answer above either.
    ...typedInto.map(async (h) => {
      const a = await answerOf(h.evaluate(emptyInPage))
      if (a === 'late') late = true
      return a === true
    }),
  ])
  return { held: held.includes(true), late }
}

/** sweepFields, for the callers that only need whether a value may have been there. */
async function clearFields(page: Page, typedInto: ElementHandle[], origin: string): Promise<boolean> {
  return (await sweepFields(page, typedInto, origin)).held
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
    if (user) {
      // VAULTFORMRACE1230: a one-step form that rendered between the two lookups shows a username field now, and a
      // password field the first lookup could not see yet. Looked for once more, so it is not taken for a two-step one.
      const again = await findPasswordField(page, origin, passSelector)
      return again ? { pw: again } : { user }
    }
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

/**
 * The login button of THIS password field, or null when there is none or it is not unambiguous (VAULTSUBMITONE1229).
 * Inside a <form>: the form's own controls (form.elements, so a control tied to it by form= counts too) whose `type`
 * PROPERTY is submit (a <button> without a type attribute is one; type="button" is not), visible, without a
 * third-party sign-in label: exactly one, or no click. Without a form: the visible button / role=button /
 * input[type=button|submit] controls AFTER the field, anywhere in its document, whose own text, value or aria-label
 * reads like a login action and not like a third-party sign-in: exactly one, or no click (VAULTSUBMITCOUNT1230). A page-header "Bejelentkezés" before the field (Ingram, measured 2026-12-28: it only reopens the
 * widget) is never a candidate. The origin of the field's frame is gated by the caller, right before the click too.
 */
async function findSubmitButton(field: Locator): Promise<ElementHandle<Element> | null> {
  const selector = 'button, input[type="button"], input[type="submit"], [role="button"]'
  // One pass in the page, bound to the field's own document: the button's handle, or null.
  const handle = await field.evaluateHandle((f, args) => {
    const re = new RegExp(args.source, args.flags)
    const third = new RegExp(args.thirdSource, args.thirdFlags)
    const doc = f.ownerDocument
    const visible = (el: Element): boolean => {
      const st = doc.defaultView?.getComputedStyle(el)
      if (!st || st.visibility === 'hidden' || st.display === 'none') return false
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    }
    const labelOf = (el: Element): string => ((el as HTMLElement).innerText || el.getAttribute('value') || el.getAttribute('aria-label') || '').trim()
    const form = (f as HTMLInputElement).form
    if (form) {
      const own = Array.from(form.elements).filter((el) => (el as HTMLButtonElement).type === 'submit' && visible(el) && !third.test(labelOf(el)))
      return own.length === 1 ? own[0]! : null
    }
    // VAULTSUBMITCOUNT1230: every candidate after the field in its document counts, not only those of the nearest
    // ancestor that holds one: a second login-labelled control further out makes the button ambiguous.
    const all = Array.from(doc.querySelectorAll(args.selector)).filter((el) => {
      if (!(f.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) || !visible(el)) return false
      const label = labelOf(el)
      return re.test(label) && !third.test(label)
    })
    return all.length === 1 ? all[0]! : null
  }, { selector, source: SUBMIT_TEXT.source, flags: SUBMIT_TEXT.flags, thirdSource: THIRD_PARTY_SIGN_IN_TEXT.source, thirdFlags: THIRD_PARTY_SIGN_IN_TEXT.flags }).catch(() => null)
  const el = handle?.asElement() ?? null
  if (!el) await handle?.dispose().catch(() => undefined)
  return el
}

/** The promise's value, or `fallback` when it does not settle (or fails) within ms. Never throws. */
async function within<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const t = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), Math.max(0, ms)) })
  try { return await Promise.race([p.catch(() => fallback), t]) } finally { if (timer) clearTimeout(timer) }
}

/** Poll `cond` (in this process: request events, flags) every 20 ms until it holds or ms passes. */
async function until(cond: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + Math.max(0, ms)
  for (;;) {
    if (await cond()) return true
    if (Date.now() >= end) return false
    await new Promise((r) => setTimeout(r, Math.min(20, Math.max(1, end - Date.now()))))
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
    // VAULTSUBMITONE1229: the login button for the click after the Enter, bound now (before the fill) to THIS document,
    // the same way the field is: a navigation makes a later click throw instead of landing in another document.
    const submitBtn = await findSubmitButton(pw.field)
    // VAULTENTERFIRST1229: whether the Enter reached the form's own submit event (a page script may then cancel it and
    // send nothing, which is client validation, not a widget that ignores Enter: clicking would submit a second time).
    // A capture listener on the window runs before any of the page's own. The flag carries no value, and sits on the
    // window, so a page that removes the field or the form after the submit still answers. '' = the field has no form;
    // null = the listener could not be set, so whether the Enter submitted cannot be told (VAULTLATEREQ1229).
    const submitProbe: string | null = submitBtn ? await within<string | null>(field.evaluate((f) => {
      const form = (f as HTMLInputElement).form
      const win = f.ownerDocument.defaultView
      if (!form || !win) return ''
      const key = '__vaultSubmitSeen' + Math.random().toString(36).slice(2)
      win.addEventListener('submit', (e) => { if (e.target === form) (win as unknown as Record<string, boolean>)[key] = true }, true)
      return key
    }), 1000, null) : ''
    const fieldFrame = pw.frame
    typedInto.push(field)

    // VAULTCLEARLIMIT1229: one upper bound from here (the fill) to the clearing, on every path below. Each wait is cut
    // to what is left of it, and the guard clears the fields when it runs out, whatever the filler is waiting on then.
    const clearBy = Date.now() + FILL_TO_CLEAR_MAX_MS - CLEAR_SLACK_MS
    const toClear = (): number => Math.max(0, clearBy - Date.now())
    const pg = page
    // VAULTCLEARRETRY1230: the result of the clearing is kept. A page that holds its thread past the deadline does not
    // answer it in time (late); that page is cleared once more after the wait for the page load, before the wait for
    // the redirect. The time limit above holds for a page that answers.
    let clearLate = false
    const clearNow = async (): Promise<void> => {
      if (pg.isClosed()) return
      const swept = await sweepFields(pg, typedInto, req.origin)
      clearLate = clearLate || swept.late
    }
    let guardRun: Promise<void> | null = null
    const guard = setTimeout(() => { guardRun = clearNow() }, FILL_TO_CLEAR_MAX_MS - CLEAR_SLACK_MS)
    /** Whether the form's own submit event fired: true (kept once seen), false, or null when the page does not answer
     *  in time. */
    let formSaw = false
    const formSubmitted = async (): Promise<boolean | null> => {
      if (formSaw || submitProbe === '') return formSaw
      if (submitProbe === null) return null
      const seen = await within<boolean | null>(field.evaluate((f, k) => (f.ownerDocument.defaultView as unknown as Record<string, boolean> | null)?.[k] === true, submitProbe), Math.min(300, toClear()), null)
      if (seen === true) formSaw = true
      return seen
    }
    // The submit's requests, watched from before the Enter. submitRequest: the first request a submit sends (a page load,
    // a non-GET XHR/fetch). longWait (VAULTSECRETREQ1228): that first request is an XHR/fetch whose body could be read
    // and does not carry the password (a username-only pre-step); only then does the field keep its value past it.
    // secretSent: a later submit request that carries the password, or may (a page load, a body that cannot be read).
    // navigated: the top frame committed a new document.
    let submitRequest = false
    let longWait = false
    let secretSent = false
    let navigated = false
    const onRequest = (r: { resourceType(): string; method(): string; postData(): string | null }): void => {
      if (!isSubmitRequest(r.resourceType(), r.method())) return
      const doc = r.resourceType() === 'document'
      let body: string | null = null
      if (!doc) { try { body = r.postData() } catch { body = null } }
      const readable = body !== null && body !== ''
      const carries = readable && carriesSecret(body, req.password)
      if (!submitRequest) {
        submitRequest = true
        longWait = !doc && readable && !carries
        return
      }
      if (doc || !readable || carries) secretSent = true
    }
    const onNavigated = (f: Frame): void => { if (f === pg.mainFrame()) navigated = true }
    try {
      typed = true
      await field.fill(req.password, { timeout: Math.max(1, Math.min(left(), toClear())) })
      if (originOf(fieldFrame.url()) !== req.origin || originOf(page.url()) !== req.origin) return result('origin-mismatch')
      // The field is emptied right after the submit, before any settling (Samu #3071 M1): a submit that does not
      // navigate (a wrong password on a script-driven page, client validation, an XHR login) would otherwise leave the
      // value in the page for the whole settle. A native submit and a script handler have sent the value by the time
      // the submit's request leaves (isSubmitRequest); without one, SUBMIT_GRACE_MS bounds the wait.
      const submitUrl = page.url()
      page.on('request', onRequest)
      page.on('framenavigated', onNavigated)
      submitted = true
      // VAULTENTERFIRST1229: the Enter first, always. A failed Enter is NOT swallowed: a field whose frame went away
      // throws here, and the catch reports unknown instead of reading the remaining page as a success.
      await field.press('Enter', { timeout: Math.max(1, Math.min(left(), toClear())) })
      let actionAt = Date.now()
      // VAULTLATEREQ1229: set when it cannot be told whether the Enter already submitted (a check got no answer in time).
      // Then there is no click, and the outcome is unknown whatever the page shows afterwards.
      let unclear = false
      if (submitBtn) {
        const sameOrigin = (): boolean => originOf(fieldFrame.url()) === req.origin && originOf(pg.url()) === req.origin
        const pageMoved = (): boolean => pg.isClosed() || navigated || withoutHash(pg.url()) !== withoutHash(submitUrl)
        // In this process, without a page round-trip: a submit request or a navigation has started.
        const enterTook = (): boolean => submitRequest || pageMoved()
        // Watch the Enter's effect. Any of these means the page took the Enter, and there is no click.
        await until(async () => enterTook() || await formSubmitted() === true, Math.min(ENTER_WAIT_MS, toClear()))
        if (!enterTook() && !formSaw) {
          // The checks before the click. Each answers true, false, or null (no answer in time: unclear).
          const sub = await formSubmitted()
          const challenge = await within<boolean | null>(secondFactorShown(pg, passSelector), Math.min(1500, toClear()), null)
          const connected = await within<boolean | null>(submitBtn.evaluate((el) => el.isConnected), Math.min(500, toClear()), null)
          // VAULTLATEREQ1229: a request or a navigation that started DURING the checks is the Enter's late submit: no
          // click (a click would be a second submit). Looked at after the checks, not only before them.
          if (enterTook() || sub === true) {
            // The Enter submitted after all.
          } else if (sub === null || challenge === null || connected === null) {
            unclear = true
          } else if (!challenge && connected && sameOrigin() && toClear() > 0) {
            // Wait for the button to become clickable WITHOUT clicking it (a trial), and stop waiting at once when a
            // submit request or a navigation starts meanwhile: that is the Enter's late submit too.
            const limit = Math.max(1, Math.min(CLICK_LIMIT_MS, toClear(), left()))
            let done = false
            const ready = await Promise.race([
              submitBtn.click({ trial: true, timeout: limit }).then(() => true, () => false),
              until(() => done || enterTook(), limit).then(() => false),
            ])
            done = true
            if (ready) {
              // Directly before the click, once more: the form's submit event, then (in this process, with nothing
              // awaited after it) the request, the navigation and the origin.
              // VAULTCLICKTOP1230: in the same page query as the submit event, the button itself (or an element inside
              // it) must be the top element at its own centre. Anything over it (an overlay, a spinner the Enter put up,
              // a consent box) would take the forced click; then there is no click, and the outcome is unknown, as when
              // a check gets no answer: something on the page moved after the Enter.
              const pre = await within<{ sub: boolean; top: boolean } | null>(field.evaluate((f, a) => {
                const win = f.ownerDocument.defaultView as unknown as Record<string, boolean> | null
                const sub = a.key !== '' && win?.[a.key] === true
                const b = a.btn
                const r = b.getBoundingClientRect()
                const root = b.getRootNode() as Document | ShadowRoot
                const at = typeof root.elementFromPoint === 'function' ? root.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null
                return { sub, top: at !== null && (at === b || b.contains(at)) }
              }, { key: submitProbe ?? '', btn: submitBtn }), Math.min(300, toClear()), null)
              if (pre?.sub) formSaw = true
              if (pre === null) unclear = true
              else if (!formSaw && !enterTook() && !pre.top) unclear = true
              else if (!formSaw && !enterTook() && sameOrigin() && toClear() > 0) {
                // VAULTCLICKLIMIT1229: forced, as the trial has just found the button clickable, so the click does not
                // open a second wait in which a request could start unseen. One click at most, never retried: a fill
                // never submits more than twice, and never twice once a request went out.
                await submitBtn.click({ force: true, timeout: Math.max(1, Math.min(CLICK_LIMIT_MS, toClear(), left())) }).catch(() => undefined)
                actionAt = Date.now()
              }
            }
          }
        }
      }
      // VAULTCLICKLIMIT1229: the first-request timer starts at the delivered Enter or click, not before it.
      await until(() => submitRequest || pg.isClosed(), Math.min(Math.max(0, actionAt + SUBMIT_GRACE_MS - Date.now()), toClear()))
      // VAULTSECRETREQ1228: a readable first request without the password (a username-only pre-step): keep the value
      // until a request that carries it, within the same one upper bound. Any other first request: cleared now.
      if (longWait) await until(() => secretSent || pg.isClosed(), toClear())
      page.off('request', onRequest)
      page.off('framenavigated', onNavigated)
      clearTimeout(guard)
      await clearNow()
      await settle(page, Math.min(left(), 8000))
      // VAULTCLEARRETRY1230: a clearing that got no answer in time (the deadline's, or the one right above) is done
      // again now, after the wait for the page load and before the wait for the redirect. The page is not closed at
      // the deadline: one that is busy may already be loading the next page after a good login.
      if (guardRun) await guardRun
      if (clearLate && !page.isClosed()) { clearLate = false; await clearNow() }
      const startOrigin = originOf(req.loginUrl)
      const otherStart = startOrigin !== null && startOrigin !== req.origin ? startOrigin : null
      // If the submit bounced through an identity provider that rendered its own page (an Okta SSO round-trip), settle
      // may have landed on the IdP's origin; wait for the chain to return before classifying, so the result is not read
      // off the IdP's page as a false unknown or success (VAULTPOSTSUBMIT1211). Back means the entry's origin, or a start
      // page on another origin (VAULTSTARTURL1209: the app the login returns to). A login that did not leave the origin
      // (a wrong password, a script-driven form) is already here and skips the wait.
      const backBy = Date.now() + Math.min(left(), POST_SUBMIT_WAIT_MS)
      const isBack = (): boolean => { const o = originOf(pg.url()); return o === req.origin || (otherStart !== null && o === otherStart) }
      while (!page.isClosed() && !isBack() && Date.now() < backBy) {
        await page.waitForLoadState('domcontentloaded', { timeout: Math.min(3000, Math.max(500, backBy - Date.now())) }).catch(() => undefined)
        if (isBack()) break
        await page.waitForTimeout(400).catch(() => undefined)
      }
      const judged = await classifyAfterSubmit(page, req.origin, passSelector, submitUrl, otherStart)
      // VAULTNORETURN1229: a login that never comes back to the entry's origin or the start page's is unknown, whatever
      // the third origin's page looks like: that page is not the site the entry is for, so it cannot verify the login.
      // A second factor shown there stays 2fa (the owner still has to act there; the tab is kept open for it).
      let outcome: LoginOutcome = !page.isClosed() && !isBack() && judged.outcome !== '2fa' ? 'unknown' : judged.outcome
      // VAULTLATEREQ1229: whether the Enter submitted could not be told, so the page afterwards does not verify anything.
      if (unclear) outcome = 'unknown'
      if (outcome === '2fa') {
        // The tab stays open for the owner only with empty fields; otherwise it is closed and the entry locks (unknown).
        keepOpen = await stayedEmpty(page, typedInto, req.origin)
        if (!keepOpen) outcome = 'unknown'
      }
      return { ...result(outcome), seen: judged.seen }
    } finally {
      clearTimeout(guard)
      page.off('request', onRequest)
      page.off('framenavigated', onNavigated)
    }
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
