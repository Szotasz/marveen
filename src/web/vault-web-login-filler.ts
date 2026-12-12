// The filler of a vault web login (VAULTLOGIN1112). It runs in the DASHBOARD process: it attaches to the calling
// agent's own browser over CDP (127.0.0.1), opens a new tab, checks the origin, types the username, the optional extra
// field (a company id) and the password, submits, classifies the result, clears any password field (and the extra
// field) still on the page, and closes the tab unless a second factor is waiting for the owner, or the login succeeded on
// an entry whose owner asked for the tab to stay open (keepOpenOnSuccess, VAULTKEEPOPEN1210). The password reaches the page only here: never an argv, a log line, a response or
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
  userSelector?: string | null
  passSelector?: string | null
  /** An optional third field of the same form (a company id): typed into the frame of the username, before the
   *  password. A selector that matches nothing visible there is 'no-form'. */
  extra?: { selector: string; value: string } | null
  /** VAULTKEEPOPEN1210: leave the tab open after a success (the password fields are emptied all the same), for a
   *  page that shows its content right after the password and keeps no session to open it again. */
  keepOpenOnSuccess?: boolean
  /** Upper bound for the whole attempt. */
  timeoutMs?: number
}

export interface FillResult {
  outcome: LoginOutcome
  /** Whether the password reached the page: set right before the fill of the password field (VAULTFILLLOCK1130),
   *  which also covers the Enter after it. A non-success after it locks the entry (VAULTUNKNOWNLOCK1129): a second try
   *  could lock the account on the site, or type the password again into a page that already took it. */
  submitted: boolean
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
/** How long a start page on another origin may take to redirect to the entry's origin (VAULTSTARTURL1209). */
export const START_REDIRECT_WAIT_MS = 10_000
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

/** Empty every password field of the page, in every frame. Best effort, never throws. */
async function clearPasswordFields(page: Page): Promise<void> {
  for (const frame of page.frames()) {
    const fields = frame.locator(PASSWORD_SELECTOR)
    const n = await fields.count().catch(() => 0)
    for (let i = 0; i < n; i++) await fields.nth(i).fill('').catch(() => undefined)
  }
}

/** Empty the extra field, if it is still in the page. Best effort, never throws. */
async function clearField(field: ElementHandle | null): Promise<void> {
  if (field) await field.fill('').catch(() => undefined)
}

async function settle(page: Page, ms: number): Promise<void> {
  await page.waitForLoadState('domcontentloaded', { timeout: ms }).catch(() => undefined)
  await page.waitForTimeout(Math.min(ms, 1500)).catch(() => undefined)
}

async function secondFactorShown(page: Page): Promise<boolean> {
  for (const frame of page.frames()) {
    if (await firstVisible(frame, OTP_SELECTOR)) return true
  }
  const text = await page.locator('body').innerText({ timeout: 2000 }).catch(() => '')
  return OTP_TEXT.test(text)
}

async function classifyAfterSubmit(page: Page, origin: string, passSelector: string): Promise<LoginOutcome> {
  if (page.isClosed()) return 'unknown'
  const top = originOf(page.url())
  const pw = await findPasswordField(page, top ?? origin, passSelector)
  if (await secondFactorShown(page)) return '2fa'
  if (pw && pw !== 'foreign') {
    const text = await page.locator('body').innerText({ timeout: 2000 }).catch(() => '')
    const alert = await page.locator('[role="alert"], .error, .alert-danger, .invalid-feedback').first().isVisible().catch(() => false)
    return alert || ERROR_TEXT.test(text) ? 'wrong' : 'unknown'
  }
  return 'success'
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
  // The extra field once its value is in it, so it can be emptied after the submit and on every exit.
  let extraField: ElementHandle | null = null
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
    extraField = h
    typed = true
    await h.fill(req.extra.value, { timeout: left() })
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

    let pw = await findPasswordField(page, req.origin, passSelector)
    if (pw === 'foreign') return result('origin-mismatch')
    if (pw === null) {
      // A two-step login: the username first, then the password on the next view.
      const user = await firstVisible(page.mainFrame(), userSelector)
      if (!user) return result('no-form')
      // The extra field goes with the username step; a form that asks for it only with the password gets it there.
      const extraOnFirst = req.extra ? await firstVisible(page.mainFrame(), req.extra.selector) !== null : false
      await user.fill(req.username, { timeout: left() })
      if (extraOnFirst) {
        const ex = await fillExtra(page, page.mainFrame())
        if (ex !== 'ok') return result(ex)
      }
      if (originOf(page.url()) !== req.origin) return result('origin-mismatch')
      await user.press('Enter', { timeout: left() })
      await settle(page, Math.min(left(), 5000))
      if (originOf(page.url()) !== req.origin) return result('origin-mismatch')
      if (await secondFactorShown(page)) { keepOpen = true; return result('2fa') }
      pw = await findPasswordField(page, req.origin, passSelector)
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
      if (user) await user.fill(req.username, { timeout: left() })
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
    typed = true
    await field.fill(req.password, { timeout: left() })
    if (originOf(pw.frame.url()) !== req.origin || originOf(page.url()) !== req.origin) {
      await clearPasswordFields(page)
      return result('origin-mismatch')
    }
    // The field is emptied right after the submit, before any settling (Samu #3071 M1): a submit that does not
    // navigate (a wrong password on a script-driven page, client validation, an XHR login) would otherwise leave the
    // value in the page for the whole settle. A native submit and a script handler have sent the value by the time the
    // submit's request leaves (isSubmitRequest); without one, SUBMIT_GRACE_MS bounds the wait.
    const firstRequest = page.waitForEvent('request', { predicate: (r) => isSubmitRequest(r.resourceType(), r.method()), timeout: SUBMIT_GRACE_MS }).catch(() => null)
    submitted = true
    await field.press('Enter', { timeout: left() })
    await firstRequest
    if (!page.isClosed()) { await clearPasswordFields(page); await clearField(extraField) }
    await settle(page, Math.min(left(), 8000))
    const outcome = await classifyAfterSubmit(page, req.origin, passSelector)
    if (outcome === '2fa' || (outcome === 'success' && req.keepOpenOnSuccess === true)) keepOpen = true
    return result(outcome)
  } catch {
    // An error after the fill or the submit reports submitted (typed or submitted stays true): the caller locks on it.
    return result('unknown')
  } finally {
    if (page && !page.isClosed()) {
      await clearPasswordFields(page)
      await clearField(extraField)
      if (!keepOpen) await page.close().catch(() => undefined)
    }
    // Dropping the CDP connection does not stop a browser we attached to.
    await browser.close().catch(() => undefined)
  }
}
