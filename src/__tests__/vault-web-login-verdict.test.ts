// VAULTFALSESUCCESS1211: the two text signals that decide whether a page after the submit confirms a login. Each is
// pinned in both directions: it catches the page of a login that did not go through, and it leaves a signed-in page
// alone. The live behaviour of the whole rule is in vault-web-login-filler.e2e.test.ts.
import { describe, it, expect } from 'vitest'
import { LOGIN_FAILED_TEXT, SIGN_IN_CONTROL_TEXT } from '../web/vault-web-login-filler.js'
import { loginReason } from '../web/vault-web-logins.js'

describe('LOGIN_FAILED_TEXT: words of a login that did not go through', () => {
  it.each([
    'Bejelentkezési hiba!',
    'Bejelentkezesi hiba',
    'Belépési hiba történt',
    'Sikertelen bejelentkezés',
    'Sikertelen azonosítás',
    'Nem sikerült a bejelentkezés',
    'Nem sikerült belépni',
    'Hibás felhasználónév vagy jelszó',
    'Hibás jelszó',
    'Érvénytelen munkamenet',
    'Érvénytelen kérés',
    'Helytelen jelszó',
    'Lejárt a munkamenet',
    'Hozzáférés megtagadva',
    'Login failed',
    'Sign-in error',
    'Authentication failed',
    'Invalid username or password',
    'Incorrect password',
    'Invalid credentials',
    'We could not sign you in',
    // ISSUE3756WEBLOGIN1222: the "log on" wording (an ASP.NET site), as the reporter quoted it.
    'The system could not log you on. Please make sure your Site, Username and Password are correct and try again.',
    'Unable to log on',
    'You cannot sign on',
    "Sorry, but we're having trouble signing you in.",
    'error=access_denied',
    'Your session has expired',
    'AADB2C90118',
  ])('catches %j', (text) => {
    expect(LOGIN_FAILED_TEXT.test(text)).toBe(true)
  })

  it.each([
    'Hibák listája',
    'Hiba bejelentése',
    'Kijelentkezés',
    'Sikeres bejelentkezés',
    'Utolsó bejelentkezés: tegnap 14:02',
    'Error log',
    'Signed in as probe-user',
    'Logged on as probe-user',
    'Last log on: yesterday 14:02',
    'Welcome back',
    'Jelszó módosítása',
    'Hibás tételek: 0',
  ])('leaves a signed-in page alone: %j', (text) => {
    expect(LOGIN_FAILED_TEXT.test(text)).toBe(false)
  })

  // A KNOWN LIMIT, stated (Samu, VAULTFALSESUCCESS1211 (i)): a signed-in page that reports failed attempts in these words
  // is read as a failed login, so the attempt is unknown and the entry locks until the owner unlocks it.
  it('KNOWN LIMIT: a signed-in security box "Sikertelen bejelentkezési kísérletek: 0" is read as a failed login', () => {
    expect(LOGIN_FAILED_TEXT.test('Sikertelen bejelentkezési kísérletek: 0')).toBe(true)
    expect(LOGIN_FAILED_TEXT.test('Failed sign-in attempts: 0')).toBe(false)
  })
})

describe('SIGN_IN_CONTROL_TEXT: the text of a sign-in control (a signed-out page)', () => {
  it.each([
    'Bejelentkezés', 'bejelentkezes', 'Belépés', 'Bejelentkezem', 'Belépek', 'Sign in', 'Sign-in', 'Signin', 'Log in', 'Login',
    // A longer label that starts with the sign-in word (Samu #3475).
    'Belépés Ügyfélkapuval', 'Bejelentkezés / Regisztráció', 'Bejelentkezés Google-fiókkal', 'Log in with Google', 'Sign in with Microsoft', 'Belépés: ügyfeleknek', 'Login | Register',
  ])('catches %j', (text) => {
    expect(SIGN_IN_CONTROL_TEXT.test(text)).toBe(true)
  })

  it.each([
    'Kijelentkezés', 'Kilépés', 'Sign out', 'Log out', 'Logout', 'Signed in', 'Utolsó belépés', 'Last login',
    // A signed-in page's own login links, with the same start (Samu #3475).
    'Bejelentkezési napló', 'Bejelentkezési előzmények', 'Belépési adatok', 'Belépések', 'Login history', 'Login activity', 'Sign-in settings',
    'Log in details', 'Belépés előzmények', 'Belépés naplója', 'Bejelentkezés időpontja', 'Login attempts',
  ])('leaves a signed-in control alone: %j', (text) => {
    expect(SIGN_IN_CONTROL_TEXT.test(text)).toBe(false)
  })
})

describe('loginReason: the code the owner reads on a locked entry', () => {
  const seen = (o: Partial<{ passwordField: boolean; failureText: boolean; signInControl: boolean }>) => ({ passwordField: false, failureText: false, signInControl: false, ...o })
  it.each([
    ['unknown', true, seen({ passwordField: true }), 'password-field'],
    ['wrong', true, seen({ passwordField: true, failureText: true }), 'password-field-error'],
    ['unknown', true, seen({ failureText: true, signInControl: true }), 'failure-text'],
    ['unknown', true, seen({ signInControl: true }), 'sign-in-control'],
    ['unknown', true, undefined, 'no-page'],
    ['unknown', false, undefined, null],
    ['success', true, seen({}), null],
    ['2fa', true, seen({}), null],
    ['origin-mismatch', true, undefined, null],
  ] as const)('%s, submitted %s, %j: %s', (outcome, submitted, s, want) => {
    expect(loginReason(outcome, submitted, s)).toBe(want)
  })
})
