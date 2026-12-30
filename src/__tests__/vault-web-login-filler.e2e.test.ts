// VAULTLOGIN1112: the filler against a REAL Chrome and local test pages (two loopback origins). What is pinned:
//   - success: the site gets the password once, the tab is closed, the session cookie stays in the profile;
//   - origin gate: a login page that redirects to another origin, and a password field only inside a foreign-origin
//     iframe, are refused without typing anything (the other origin receives no POST at all);
//   - 2FA / captcha: the outcome is 2fa, the tab stays open for the owner, and every password field in it is EMPTY;
//   - a wrong password: the outcome is wrong, the field is emptied, the tab is closed;
//   - a two-step login (username, then password); a page with no form;
//   - submitted (VAULTUNKNOWNLOCK1129): true once the password was submitted, also when the result is unknown (a page
//     that answers the submit with the bare form again); false for every exit before it (a load error included);
//   - leak search: the password is not in the result, and not in any file of the browser profile after the browser
//     has closed.
// Skipped (visibly) where no Chrome or Chromium is installed.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer as netServer } from 'node:net'
import { chromium, type Browser } from 'playwright-core'
import { chromeExecutable, agentBrowserArgs, writePasswordManagerOff } from '../web/agent-browser.js'
import { fillWebLogin, isSubmitRequest, playwrightDebugOn, SUBMIT_GRACE_MS, type AfterSubmitSeen } from '../web/vault-web-login-filler.js'
import type { LoginOutcome } from '../web/vault-web-logins.js'

const CHROME = chromeExecutable()
const SECRET = 'pw-' + Math.random().toString(36).slice(2) + '-Zq9'
const USER = 'probe-user'

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = netServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)) })
  })
}

const html = (title: string, body: string): string => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`
const form = (action: string, extra = ''): string =>
  `<form action="${action}" method="post"><label>User <input name="u" autocomplete="username"></label><label>Password <input type="password" name="p"></label><button>Sign in</button></form>${extra}`

const COMPANY = 'firm-' + Math.random().toString(36).slice(2)
const companyForm = (action: string): string =>
  `<form action="${action}" method="post"><label>Company <input name="c" id="company"></label><label>User <input name="u" autocomplete="username"></label><label>Password <input type="password" name="p"></label><button>Sign in</button></form>`

const LOG_ON_REFUSED = 'The system could not log you on. Please make sure your Site, Username and Password are correct and try again.'

/** What an /after-* page does to the field it keeps, right after the submit (VAULTCLEARHIDDEN1229). */
const AFTER_SUBMIT: Record<string, string> = {
  hidden: "f.style.display='none'",
  disabled: 'kept.disabled=true',
  readonly: 'kept.readOnly=true',
  // a "show password" button: no password field any more
  shown: "kept.type='text'",
  removed: 'kept.remove()',
  // disabled, and drawn again from the page's own state (TRACKED)
  state: 'kept.disabled=true',
  // writes the typed value back once, after the field was emptied
  once: 'setTimeout(function(){kept.value=typed},900)',
  // writes the typed value back for as long as the page lives
  stubborn: "setInterval(function(){kept.value=typed},50)",
}
/** React's way with a field: a value set on the element itself is known already, and its input event changes nothing. */
const TRACKED = `Object.defineProperty(kept,'value',{get:now,set:function(v){seen=''+v;d.set.call(kept,v)}})
kept.addEventListener('input',function(){if(now()!==seen)seen=state=now()})
setInterval(function(){if(now()!==state)kept.value=state},50)`

const posts: Array<{ site: 'A' | 'B'; path: string; body: string }> = []
/** Values the other origin's company field received (site B /company-trap). */
const bSaw: string[] = []
/** Milliseconds from the submit event to the moment the page saw its password field empty (reported by the page). */
const clearedAfter: number[] = []
let A = '', B = ''

function siteA(): Server {
  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    res.setHeader('content-type', 'text/html')
    if (url.pathname === '/report') { clearedAfter.push(Number(url.searchParams.get('ms'))); res.end('ok'); return }
    if (req.method === 'POST' && url.pathname === '/api/xhr-login') {
      let body = ''
      req.on('data', (d) => (body += d))
      req.on('end', () => { posts.push({ site: 'A', path: url.pathname, body }); setTimeout(() => { res.writeHead(401); res.end('{}') }, 1500) })
      return
    }
    if (req.method === 'POST') {
      let body = ''
      req.on('data', (d) => (body += d))
      req.on('end', () => {
        posts.push({ site: 'A', path: url.pathname, body })
        const f = new URLSearchParams(body)
        if (url.pathname === '/login') {
          if (f.get('p') === SECRET && f.get('u') === USER) { res.writeHead(303, { location: '/app', 'set-cookie': 'sid=ok; Path=/; HttpOnly' }); res.end(); return }
          res.end(html('Login', '<p role="alert">Wrong password</p>' + form('/login')))
          return
        }
        // A login form with a "Keep me signed in" checkbox that answers a wrong password with an alert and the same form
        // (#3574 review 6390054584): the checkbox label must not read as a second factor.
        if (url.pathname === '/login-keep') {
          res.end(html('Login', '<p role="alert">Wrong password</p>' + form('/login-keep', '<label><input type="checkbox" name="k"> Keep me signed in</label>')))
          return
        }
        if (url.pathname === '/login-2fa') { res.end(html('Verify', '<p>Enter the verification code</p><input autocomplete="one-time-code" name="otp">')); return }
        if (url.pathname === '/login-captcha') { res.end(html('Login', form('/login-captcha', `<iframe src="${B}/recaptcha/frame"></iframe>`))); return }
        // Answers the submit with the bare form again: no error, no second factor, the field still there.
        // The username step of a two-step login that never shows a password field.
        if (url.pathname === '/two-step-nopw') { res.end(html('Next', '<h1>Check your inbox</h1>')); return }
        if (url.pathname === '/login-silent') { res.end(html('Login', form('/login-silent'))); return }
        // The extra field (a company id): the login succeeds only with all three values.
        if (url.pathname === '/login-company') {
          if (f.get('c') === COMPANY && f.get('u') === USER && f.get('p') === SECRET) { res.writeHead(303, { location: '/app' }); res.end(); return }
          res.end(html('Login', '<p role="alert">Wrong password</p>' + companyForm('/login-company')))
          return
        }
        if (url.pathname === '/two-step-company-user') {
          if (f.get('c') !== COMPANY) { res.end(html('?', 'no company')); return }
          res.end(html('Password', `<form action="/login-company" method="post"><input type="hidden" name="u" value="${USER}"><input type="hidden" name="c" value="${COMPANY}"><input type="password" name="p"><button>Go</button></form>`))
          return
        }
        if (url.pathname === '/two-step-company-later-user') {
          res.end(html('Password', `<form action="/login-company" method="post"><input type="hidden" name="u" value="${USER}"><input name="c" id="company"><input type="password" name="p"><button>Go</button></form>`))
          return
        }
        // VAULTFIELDWAIT1211: the password view of a two-step login renders well after its load.
        if (url.pathname === '/two-step-late-user') { res.end(html('Password', `<div id="box"></div><script>setTimeout(function () { document.getElementById('box').innerHTML = '<form action="/login" method="post"><input type="hidden" name="u" value="${USER}"><input type="password" name="p"><button>Go</button></form>' }, 4000)</script>`)); return }
        if (url.pathname === '/two-step-user') { res.end(html('Password', `<form action="/login" method="post"><input type="hidden" name="u" value="${USER}"><input type="password" name="p"><button>Go</button></form>`)); return }
        // A Microsoft-style post-password approval screen: no password field, no OTP input, only text telling the owner
        // to approve on the phone. Must read as a second factor (tab kept open), not as a finished login.
        if (url.pathname === '/login-kmsi') { res.end(html('Verify', '<h1>Approve sign in request</h1><p>Open your Microsoft Authenticator app and enter the number shown to sign in.</p>')); return }
        // VAULTFALSESUCCESS1211: logins that did NOT go through, on a next page without a password field.
        if (url.pathname === '/fail-unknown-words') { res.end(html('Error', '<h1>Bejelentkezési hiba!</h1><a href="/">Vissza</a>')); return }
        if (url.pathname === '/fail-known-words') { res.end(html('Error', '<h1>Hibás felhasználónév vagy jelszó</h1><a href="/">Vissza</a>')); return }
        // ISSUE3756WEBLOGIN1222: the "log on" wording of an ASP.NET site, with no alert role: without and with the form.
        if (url.pathname === '/fail-logon') { res.end(html('Site', `<p>${LOG_ON_REFUSED}</p><a href="/">Back</a>`)); return }
        if (url.pathname === '/fail-logon-form') { res.end(html('Site', `<p>${LOG_ON_REFUSED}</p>` + form('/fail-logon-form'))); return }
        if (url.pathname === '/fail-idp') { res.end(html('Error', '<h1>Sorry, but we are having trouble signing you in.</h1><p>AADB2C90118</p>')); return }
        if (url.pathname === '/fail-back-error') { res.writeHead(302, { location: `${B}/callback?error=access_denied` }); res.end(); return }
        if (url.pathname === '/fail-back-signedout') { res.writeHead(302, { location: `${B}/signedout` }); res.end(); return }
        // Working logins the stricter rule must keep: back to the app's origin signed in, and a same-origin app page
        // whose menu says "Hibák" and "Kijelentkezés".
        if (url.pathname === '/ok-back-home') { res.writeHead(302, { location: `${B}/home` }); res.end(); return }
        if (url.pathname === '/ok-menu') { res.writeHead(303, { location: '/app-menu' }); res.end(); return }
        if (url.pathname === '/ok-security-box') { res.writeHead(303, { location: '/app-security-box' }); res.end(); return }
        if (url.pathname === '/fail-signedout-long') { res.end(html('Home', '<h1>Üdvözlünk</h1><button>Belépés Ügyfélkapuval</button>')); return }
        if (url.pathname === '/ok-login-links') { res.writeHead(303, { location: '/app-login-links' }); res.end(); return }
        if (url.pathname === '/fail-foreign-frame') { res.end(html('Login', '<h1>Folytatás</h1><iframe src="' + B + '/login" width="600" height="300"></iframe>')); return }
        res.end(html('?', 'unknown'))
      })
      return
    }
    if (url.pathname === '/login') { res.end(html('Login', form('/login'))); return }
    // A form with a password field only (ISSUE3756WEBLOGIN1222): there is no username field to find.
    if (url.pathname === '/password-only') { res.end(html('Login', `<form action="/login" method="post"><input type="hidden" name="u" value="${USER}"><input type="password" name="p"><button>Go</button></form>`)); return }
    // VAULTFIELDWAIT1211: a widget that renders the login form 4 s after the load (longer than the settle), as Ingram's
    // Okta widget does.
    if (url.pathname === '/late-form') { res.end(html('Login', `<div id="box">Loading</div><script>setTimeout(function () { document.getElementById('box').innerHTML = ${JSON.stringify(form('/login'))} }, 4000)</script>`)); return }
    // VAULTORIGINRECHECK1229: a page that passes the origin gate after its load, then (during the form wait) sends the
    // tab by a script to the other origin, whose page shows a username field (or a whole login form) of its own.
    const lateLeave = ({ '/late-leave-user': '/user-trap', '/late-leave-form': '/login' } as Record<string, string>)[url.pathname]
    if (lateLeave) { res.end(html('Loading', `<p>Loading</p><script>setTimeout(function () { location.href = '${B}${lateLeave}' }, 2500)</script>`)); return }
    if (url.pathname === '/two-step-late') { res.end(html('User', '<form action="/two-step-late-user" method="post"><input name="u" autocomplete="username"><button>Next</button></form>')); return }
    if (url.pathname === '/login-2fa-page') { res.end(html('Login', form('/login-2fa'))); return }
    if (url.pathname === '/captcha') { res.end(html('Login', form('/login-captcha'))); return }
    if (url.pathname === '/keep') { res.end(html('Login', form('/login-keep', '<label><input type="checkbox" name="k"> Keep me signed in</label>'))); return }
    if (url.pathname === '/kmsi') { res.end(html('Login', form('/login-kmsi'))); return }
    if (url.pathname === '/redirect-user') { res.writeHead(302, { location: `${B}/user-only` }); res.end(); return }
    if (url.pathname === '/redirect') { res.writeHead(302, { location: `${B}/login` }); res.end(); return }
    if (url.pathname === '/framed') { res.end(html('Framed', `<h1>Shop</h1><iframe src="${B}/login" width="600" height="300"></iframe>`)); return }
    if (url.pathname === '/two-step') { res.end(html('User', '<form action="/two-step-user" method="post"><input name="u" autocomplete="username"><button>Next</button></form>')); return }
    // A script-driven form: the submit is intercepted, the page does not navigate, and the field KEEPS its value,
    // then a captcha frame appears. Only the filler's own clearing can empty it.
    if (url.pathname === '/spa-captcha') {
      res.end(html('Login', `<form id="f"><input name="u" autocomplete="username"><input type="password" id="p"><button>Sign in</button></form><div id="cap"></div>
<script>document.getElementById('f').addEventListener('submit', function (e) { e.preventDefault(); document.getElementById('cap').innerHTML = '<iframe src="${B}/recaptcha/frame"></iframe>' })</script>`))
      return
    }
    // VAULTCLEARHIDDEN1229: a script-driven form that asks for a code and does something to the field it keeps
    // (window.kept). The page reports how long after the submit the field became empty.
    const after = /^\/after-(company-)?(\w+)$/.exec(url.pathname)
    if (after && AFTER_SUBMIT[after[2]!]) {
      const [field, first] = after[1] ? ['<input name="c" id="company"><input type="hidden" id="p">', 'c'] : ['<input type="password" id="p" name="p">', 'p']
      res.end(html('Login', `<form id="f"><input name="u" autocomplete="username">${field}<button>Sign in</button></form><div id="code"></div>
<script>var f=document.getElementById('f'),kept=f.elements['${first}'],d=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value'),seen='',state=''
function now(){return d.get.call(kept)}
${after[2] === 'state' ? TRACKED : ''}
f.addEventListener('submit',function(e){e.preventDefault();var t0=performance.now(),typed=now()
document.getElementById('code').innerHTML='<input autocomplete="one-time-code" name="otp">'
var iv=setInterval(function(){if(now()===''){clearInterval(iv);new Image().src='/report?ms='+Math.round(performance.now()-t0)}},5)
${AFTER_SUBMIT[after[2]!]}})</script>`))
      return
    }
    // Script-driven logins that do NOT navigate (Samu #3071 M1): the page reports how long after its submit event the
    // password field became empty. One sends the value with a slow XHR, one sends nothing (client validation).
    if (url.pathname === '/xhr-login') { res.end(html('Login', `<form id="f"><input name="u" autocomplete="username"><input type="password" id="p" name="p"><button>Sign in</button></form><script>var f=document.getElementById('f'),p=document.getElementById('p');f.addEventListener('submit',function(e){e.preventDefault();var t0=performance.now();var iv=setInterval(function(){if(p.value===''){clearInterval(iv);new Image().src='/report?ms='+Math.round(performance.now()-t0)}},5);fetch('/api/xhr-login',{method:'POST',body:JSON.stringify({u:f.u.value,p:p.value})}).then(function(){var a=document.createElement('p');a.setAttribute('role','alert');a.textContent='Wrong password';document.body.appendChild(a)})})</script>`)); return }
    if (url.pathname === '/noreq-login') { res.end(html('Login', `<form id="f"><input name="u" autocomplete="username"><input type="password" id="p" name="p"><button>Sign in</button></form><script>var f=document.getElementById('f'),p=document.getElementById('p');f.addEventListener('submit',function(e){e.preventDefault();var t0=performance.now();var iv=setInterval(function(){if(p.value===''){clearInterval(iv);new Image().src='/report?ms='+Math.round(performance.now()-t0)}},5);})</script>`)); return }
    // An image request leaves first, the login XHR 150 ms later (Dani #3071): the field must not be emptied by the image.
    if (url.pathname === '/late-xhr-login') { res.end(html('Login', `<form id="f"><input name="u" autocomplete="username"><input type="password" id="p" name="p"><button>Sign in</button></form><script>var f=document.getElementById('f'),p=document.getElementById('p');f.addEventListener('submit',function(e){e.preventDefault();new Image().src='/pixel.gif?'+Date.now();setTimeout(function(){fetch('/api/xhr-login',{method:'POST',body:JSON.stringify({u:f.u.value,p:p.value})})},150)})</script>`)); return }
    if (url.pathname === '/two-step-noform') { res.end(html('User', '<form action="/two-step-nopw" method="post"><input name="u" autocomplete="username"><button>Next</button></form>')); return }
    if (url.pathname === '/silent') { res.end(html('Login', form('/login-silent'))); return }
    // A page that navigates to ANOTHER origin as soon as the password field gets input (N3): the Enter must not land
    // on the other origin's form, and nothing may be POSTed there.
    if (url.pathname === '/toctou') { res.end(html('Login', `<form action="/login" method="post"><input name="u" autocomplete="username"><input type="password" name="p" oninput="location.href='${B}/login'"><button>Sign in</button></form>`)); return }
    // VAULTFILLLOCK1130: the password field sits in a same-origin frame that removes itself as soon as the field gets input.
    // VAULTFILLLOCK1130: an input handler that holds the page's thread for 8 s (the fill cannot finish in time), and one
    // that starts a navigation to the other origin and holds the thread until it has committed.
    if (url.pathname === '/fill-hang') { res.end(html('Login', `<form action="/login" method="post"><input name="u" autocomplete="username"><input type="password" name="p" oninput="var t=Date.now();while(Date.now()-t<8000){}"><button>Sign in</button></form>`)); return }
    if (url.pathname === '/toctou-busy') { res.end(html('Login', `<form action="/login" method="post"><input name="u" autocomplete="username"><input type="password" name="p" oninput="location.href='${B}/login';var t=Date.now();while(Date.now()-t<1500){}"><button>Sign in</button></form>`)); return }
    // VAULTFILLLOCK1130: the same navigation on the USERNAME's input: the gate before the password fill catches it.
    if (url.pathname === '/user-leaves') { res.end(html('Login', `<form action="/login" method="post"><input name="u" autocomplete="username" oninput="location.href='${B}/login';var t=Date.now();while(Date.now()-t<1500){}"><input type="password" name="p"><button>Sign in</button></form>`)); return }
    if (url.pathname === '/detach') { res.end(html('Login', '<h1>Shop</h1><iframe src="/detach-inner" width="600" height="300"></iframe>')); return }
    if (url.pathname === '/detach-inner') { res.end(html('Login', `<form action="/login" method="post"><input name="u" autocomplete="username"><input type="password" name="p" oninput="parent.document.querySelector('iframe').remove()"><button>Sign in</button></form>`)); return }
    if (url.pathname === '/company') { res.end(html('Login', companyForm('/login-company'))); return }
    // Szotasz #3379: the username's input sends the page to the other origin's company form (and holds the thread until
    // the navigation has committed): one page with all three fields, and the username step of a two-step login.
    if (url.pathname === '/company-user-leaves') {
      res.end(html('Login', `<form action="/login-company" method="post"><input name="c" id="company"><input name="u" autocomplete="username" oninput="location.href='${B}/company-trap';var t=Date.now();while(Date.now()-t<1500){}"><input type="password" name="p"><button>Sign in</button></form>`))
      return
    }
    if (url.pathname === '/two-step-company-user-leaves') {
      res.end(html('User', `<form action="/two-step-company-user" method="post"><input name="c" id="company"><input name="u" autocomplete="username" oninput="location.href='${B}/company-trap';var t=Date.now();while(Date.now()-t<1500){}"><button>Next</button></form>`))
      return
    }
    // The page leaves on the extra field's own input: the value was typed, so the mismatch after it counts as submitted.
    if (url.pathname === '/company-extra-leaves') {
      res.end(html('Login', `<form action="/login-company" method="post"><input name="c" id="company" oninput="location.href='${B}/login';var t=Date.now();while(Date.now()-t<1500){}"><input name="u" autocomplete="username"><input type="password" name="p"><button>Sign in</button></form>`))
      return
    }
    // The same without holding the thread, to a page that answers late: the origin check still reads this origin, and
    // the next Playwright call waits for the navigation and throws (LOGINFILLERFLAKY1223).
    const lateTo = ({ '/company-extra-leaves-late': `${B}/late`, '/company-extra-reloads-late': '/late', '/company-extra-breaks-late': '/late-broken' } as Record<string, string>)[url.pathname]
    if (lateTo) {
      res.end(html('Login', `<form action="/login-company" method="post"><input name="c" id="company" oninput="location.href='${lateTo}'"><input name="u" autocomplete="username"><input type="password" name="p"><button>Sign in</button></form>`))
      return
    }
    if (url.pathname === '/late') { setTimeout(() => res.end(html('Late', '<h1>No form here</h1>')), 800); return }
    if (url.pathname === '/late-broken') { setTimeout(() => req.socket.destroy(), 800); return }
    if (url.pathname === '/password-leaves-late') { res.end(html('Login', `<form action="/login" method="post"><input name="u" autocomplete="username"><input type="password" name="p" oninput="location.href='${B}/late'"><button>Sign in</button></form>`)); return }
    if (url.pathname === '/two-step-company') { res.end(html('User', '<form action="/two-step-company-user" method="post"><input name="c" id="company"><input name="u" autocomplete="username"><button>Next</button></form>')); return }
    if (url.pathname === '/two-step-company-later') { res.end(html('User', '<form action="/two-step-company-later-user" method="post"><input name="u" autocomplete="username"><button>Next</button></form>')); return }
    // A script-driven form with the company field that shows a captcha after the submit: the tab stays open, and the
    // company field must be empty in it.
    if (url.pathname === '/company-captcha') {
      res.end(html('Login', `<form id="f"><input name="c" id="company"><input name="u" autocomplete="username"><input type="password" id="p"><button>Sign in</button></form><div id="cap"></div>
<script>document.getElementById('f').addEventListener('submit', function (e) { e.preventDefault(); document.getElementById('cap').innerHTML = '<iframe src="${B}/recaptcha/frame"></iframe>' })</script>`))
      return
    }
    if (url.pathname === '/noform') { res.end(html('Nothing', '<h1>No form here</h1>')); return }
    if (url.pathname === '/app') { res.end(html('App', '<h1>Signed in</h1>')); return }
    if (url.pathname === '/app-login-links') { res.end(html('App', '<nav><a href="/log">Bejelentkezési napló</a><a href="/data">Belépési adatok</a><a href="/hist">Login history</a><a href="/out">Kijelentkezés</a></nav><h1>Üdv</h1>')); return }
    if (url.pathname === '/app-security-box') { res.end(html('App', '<h1>Üdv</h1><aside>Sikertelen bejelentkezési kísérletek: 0</aside><a href="/out">Kijelentkezés</a>')); return }
    if (url.pathname === '/app-menu') { res.end(html('App', '<nav><a href="/">Főoldal</a><a href="/err">Hibák listája</a><a href="/out">Kijelentkezés</a></nav><h1>Üdv</h1>')); return }
    // VAULTFALSESUCCESS1211: login pages whose submit lands on the pages above, and two script logins that replace the
    // form on the same URL: one with the app (works), one with an error the old ERROR_TEXT does not know.
    const failForm = /^\/form-(fail-unknown-words|fail-known-words|fail-idp|fail-logon|fail-logon-form|fail-back-error|fail-back-signedout|ok-back-home|ok-menu|ok-security-box|fail-signedout-long|ok-login-links|fail-foreign-frame)$/.exec(url.pathname)
    if (failForm) { res.end(html('Login', form('/' + failForm[1]))); return }
    if (url.pathname === '/spa-ok' || url.pathname === '/spa-fail') {
      const after = url.pathname === '/spa-ok' ? '<h1>Dashboard</h1><a href="/">Kijelentkezés</a>' : '<h2>Bejelentkezési hiba!</h2>'
      res.end(html('Login', `<div id="box"><form id="f"><input name="u" autocomplete="username"><input type="password" id="p" name="p"><button>Go</button></form></div><script>document.getElementById('f').addEventListener('submit',function(e){e.preventDefault();fetch('/api/spa',{method:'POST',body:'x'}).finally(function(){document.getElementById('box').innerHTML='${after}'})})</script>`))
      return
    }
    res.end(html('Home', '<h1>Home</h1>'))
  })
}
function siteB(): Server {
  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    res.setHeader('content-type', 'text/html')
    if (req.method === 'POST') {
      let body = ''
      req.on('data', (d) => (body += d))
      req.on('end', () => { posts.push({ site: 'B', path: url.pathname, body }); res.end(html('B', 'ok')) })
      return
    }
    if (url.pathname === '/login') { res.end(html('Other origin', form('/login'))); return }
    if (url.pathname === '/late') { setTimeout(() => res.end(html('Other origin', '<h1>No form here</h1>')), 800); return }
    // The start of a page whose rest never comes: the load times out with the page already on this origin.
    if (url.pathname === '/start-hangs') { res.write('<!doctype html><title>Loading</title><p>Loading</p>' + ' '.repeat(4096)); return }
    // Szotasz #3379: the other origin's page has a company field of its own; any value typed into it is reported with a
    // synchronous request, so the server has it before the fill returns.
    if (url.pathname === '/saw') { bSaw.push(url.searchParams.get('v') ?? ''); res.end('ok'); return }
    if (url.pathname === '/company-trap') {
      res.end(html('Other origin', `<form action="/login" method="post"><input name="c" id="company" oninput="var x=new XMLHttpRequest();x.open('GET','/saw?v='+encodeURIComponent(this.value),false);x.send()"><input name="u" autocomplete="username"><input type="password" name="p"><button>Sign in</button></form>`))
      return
    }
    // VAULTSTARTURL1209: start pages on the other origin. One redirects (HTTP) to the entry origin's login form, one gets
    // there by a script after 2.5 s (longer than the settle), one redirects within its own origin to its own login form.
    if (url.pathname === '/start-to-a') { res.writeHead(302, { location: `${A}/login` }); res.end(); return }
    if (url.pathname === '/start-js-to-a') { res.end(html('Loading', `<p>Redirecting</p><script>setTimeout(function () { location.href = '${A}/login' }, 2500)</script>`)); return }
    if (url.pathname === '/start-stays') { res.writeHead(302, { location: '/login' }); res.end(); return }
    // VAULTFALSESUCCESS1211: the app's own pages after a login on the entry origin: signed in, signed out, an error.
    if (url.pathname === '/home') { res.end(html('App', '<h1>Welcome back</h1><a href="/out">Sign out</a>')); return }
    if (url.pathname === '/signedout') { res.end(html('App', '<h1>Welcome</h1><a href="/login">Sign in</a>')); return }
    if (url.pathname === '/callback') { res.end(html('App', '<h1>Could not sign in</h1>')); return }
    const toForm = /^\/start-(fail-back-signedout|ok-back-home)$/.exec(url.pathname)
    if (toForm) { res.writeHead(302, { location: `${A}/form-${toForm[1]}` }); res.end(); return }
    // VAULTORIGINRECHECK1229: a username field that reports any value typed into it (a synchronous request, so the
    // server has it before the fill returns).
    if (url.pathname === '/user-trap') {
      res.end(html('Other origin', `<form action="/next" method="post"><input name="u" autocomplete="username" oninput="var x=new XMLHttpRequest();x.open('GET','/saw?v='+encodeURIComponent(this.value),false);x.send()"><button>Next</button></form>`))
      return
    }
    if (url.pathname === '/user-only') { res.end(html('Other origin', '<form action="/next" method="post"><input name="u" autocomplete="username"><button>Next</button></form>')); return }
    res.end(html('B', '<p>recaptcha</p>'))
  })
}

let servers: Server[] = []
let chrome: ChildProcess | null = null
let profile = ''
let cdp = ''
let observer: Browser | null = null

async function openPages(): Promise<Array<{ url: string; passwordValues: string[] }>> {
  const out: Array<{ url: string; passwordValues: string[] }> = []
  for (const ctx of observer!.contexts()) {
    for (const p of ctx.pages()) {
      const vals: string[] = []
      for (const f of p.frames()) {
        vals.push(...await f.locator('input[type="password"]').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value)).catch(() => []))
      }
      out.push({ url: p.url(), passwordValues: vals })
    }
  }
  return out
}

/** What the last attempt saw after its submit (VAULTFALSESUCCESS1211); the outcome checks below compare the rest. */
let lastSeen: AfterSubmitSeen | undefined
async function fill(req: Parameters<typeof fillWebLogin>[0]): Promise<{ outcome: LoginOutcome; submitted: boolean }> {
  const { seen, ...rest } = await fillWebLogin(req)
  lastSeen = seen
  return rest
}

const run = (path: string, extra: Partial<Parameters<typeof fillWebLogin>[0]> = {}) =>
  fill({ cdpEndpoint: cdp, origin: A, loginUrl: `${A}${path}`, username: USER, password: SECRET, timeoutMs: 30_000, ...extra })

describe.skipIf(!CHROME)('vault web login filler against a real Chrome', () => {
  beforeAll(async () => {
    const [pa, pb] = [await freePort(), await freePort()]
    A = `http://127.0.0.1:${pa}`
    B = `http://localhost:${pb}`
    servers = [siteA().listen(pa, '127.0.0.1'), siteB().listen(pb, '127.0.0.1')]
    profile = mkdtempSync(join(tmpdir(), 'vl-filler-profile-'))
    writePasswordManagerOff(profile)
    // The product's own launch arguments, headless here and without the sandbox (CI runners). Port 0: Chrome picks
    // a free debugging port itself and writes it to DevToolsActivePort. A port picked here could be taken by another
    // test before Chrome binds it, and Chrome does not exit then: it logs the bind error and keeps running.
    const args = agentBrowserArgs(profile, 0, {}, 'darwin').filter((a) => a !== 'about:blank')
    chrome = spawn(CHROME!, [...args, '--headless=new', '--no-sandbox', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] })
    // The start's stderr is kept for the error below; the pipe is drained for the whole run.
    let startErr = ''
    let starting = true
    chrome.stderr!.on('data', (d: Buffer) => { if (starting) startErr = (startErr + d.toString()).slice(-2000) })
    let exited: string | null = null
    chrome.once('exit', (code, signal) => { exited = `exit code ${code}, signal ${signal}` })
    chrome.once('error', (e) => { exited = `spawn error ${e.message}` })
    const tail = (): string => startErr.trim().split('\n').slice(-5).join('\n')
    // The wait runs to just under the hook's 60 s, and ends with a reason, not with the connect's ECONNREFUSED.
    const deadline = Date.now() + 50_000
    for (;;) {
      if (exited) throw new Error(`Chrome exited before its DevTools came up (${exited}). Its stderr ended with:\n${tail()}`)
      let port = ''
      try { port = readFileSync(join(profile, 'DevToolsActivePort'), 'utf-8').split('\n')[0]!.trim() } catch { /* not yet */ }
      if (/^\d+$/.test(port)) {
        cdp = `http://127.0.0.1:${port}`
        try { if ((await fetch(`${cdp}/json/version`, { signal: AbortSignal.timeout(2000) })).ok) break } catch { /* not yet */ }
      }
      if (Date.now() > deadline) {
        chrome.kill('SIGTERM')
        throw new Error(port
          ? `Chrome's DevTools did not answer on port ${port} within 50 s. Its stderr ended with:\n${tail()}`
          : `Chrome did not write DevToolsActivePort into its profile within 50 s. Its stderr ended with:\n${tail()}`)
      }
      await new Promise((r) => setTimeout(r, 250))
    }
    starting = false
    observer = await chromium.connectOverCDP(cdp)
  }, 60_000)

  afterAll(async () => {
    await observer?.close().catch(() => undefined)
    chrome?.kill('SIGTERM')
    await new Promise((r) => setTimeout(r, 1500))
    // Leak search over the closed profile: no file holds the password.
    const hits: string[] = []
    const walk = (d: string): void => {
      for (const n of readdirSync(d)) {
        const p = join(d, n)
        let st
        try { st = statSync(p) } catch { continue }
        if (st.isDirectory()) walk(p)
        else if (st.size < 20 * 1024 * 1024) { try { if (readFileSync(p).includes(SECRET)) hits.push(p) } catch { /* locked */ } }
      }
    }
    try { walk(profile) } finally { rmSync(profile, { recursive: true, force: true }) }
    for (const s of servers) s.close()
    expect(hits).toEqual([])
  }, 30_000)

  it('success: one POST with the password, the tab closed, the session cookie in the profile', async () => {
    posts.length = 0
    const r = await run('/login')
    expect(r).toEqual({ outcome: 'success', submitted: true })
    expect(JSON.stringify(r)).not.toContain(SECRET)
    expect(posts.filter((p) => p.body.includes(SECRET))).toHaveLength(1)
    expect((await openPages()).filter((p) => p.url.startsWith(A))).toEqual([])
    const cookies = await observer!.contexts()[0]!.cookies(A)
    expect(cookies.map((c) => c.name)).toContain('sid')
  }, 60_000)

  it('origin gate: a redirect to another origin is refused, nothing typed, no POST anywhere', async () => {
    posts.length = 0
    expect(await run('/redirect')).toEqual({ outcome: 'origin-mismatch', submitted: false })
    expect(posts).toEqual([])
  }, 60_000)

  it('origin gate: a redirect to another origin that asks for the username first: not even the username is typed', async () => {
    posts.length = 0
    expect(await run('/redirect-user')).toEqual({ outcome: 'origin-mismatch', submitted: false })
    expect(posts).toEqual([])
  }, 60_000)

  // VAULTSTARTURL1209: a start URL on another origin is only where the browser starts.
  it('start URL on another origin: the redirect chain ends on the entry origin, the form there is filled', async () => {
    posts.length = 0
    const r = await fill({ cdpEndpoint: cdp, origin: A, loginUrl: `${B}/start-to-a`, username: USER, password: SECRET, timeoutMs: 30_000 })
    expect(r).toEqual({ outcome: 'success', submitted: true })
    expect(posts.filter((p) => p.body.includes(SECRET)).map((p) => p.site)).toEqual(['A'])
  }, 60_000)

  it('start URL on another origin that reaches the entry origin by a slow script redirect: filled', async () => {
    posts.length = 0
    const r = await fill({ cdpEndpoint: cdp, origin: A, loginUrl: `${B}/start-js-to-a`, username: USER, password: SECRET, timeoutMs: 30_000 })
    expect(r).toEqual({ outcome: 'success', submitted: true })
    expect(posts.filter((p) => p.body.includes(SECRET)).map((p) => p.site)).toEqual(['A'])
  }, 60_000)

  it('start URL whose redirect chain ends on its own origin (a login form there): origin-mismatch, nothing typed', async () => {
    posts.length = 0
    expect(await fill({ cdpEndpoint: cdp, origin: A, loginUrl: `${B}/start-stays`, username: USER, password: SECRET, timeoutMs: 30_000 }))
      .toEqual({ outcome: 'origin-mismatch', submitted: false })
    expect(posts).toEqual([])
    for (const p of await openPages()) expect(p.passwordValues.every((v) => v === '')).toBe(true)
  }, 60_000)

  it('start URL that is itself a login form on another origin: the password is never typed there', async () => {
    posts.length = 0
    expect(await fill({ cdpEndpoint: cdp, origin: A, loginUrl: `${B}/login`, username: USER, password: SECRET, timeoutMs: 30_000 }))
      .toEqual({ outcome: 'origin-mismatch', submitted: false })
    expect(posts).toEqual([])
    expect((await openPages()).filter((p) => p.url.startsWith(B))).toEqual([])
  }, 60_000)

  it('origin gate: a password field only in a foreign-origin iframe is refused, nothing typed', async () => {
    posts.length = 0
    expect(await run('/framed')).toEqual({ outcome: 'origin-mismatch', submitted: false })
    expect(posts).toEqual([])
    for (const p of await openPages()) expect(p.passwordValues.every((v) => v === '')).toBe(true)
  }, 60_000)

  it('2FA: the outcome is 2fa and the tab stays open for the owner', async () => {
    const r = await run('/login-2fa-page')
    expect(r).toEqual({ outcome: '2fa', submitted: true })
    expect((await openPages()).some((p) => p.url === `${A}/login-2fa`)).toBe(true)
  }, 60_000)

  it('a Microsoft-style approval screen after the password (no OTP field): 2fa, the tab stays open', async () => {
    const r = await run('/kmsi')
    expect(r).toEqual({ outcome: '2fa', submitted: true })
    expect((await openPages()).some((p) => p.url === `${A}/login-kmsi`)).toBe(true)
  }, 60_000)

  it('a wrong password on a form with a "Keep me signed in" checkbox: wrong, not 2fa', async () => {
    const r = await run('/keep', { password: 'not-the-password' })
    expect(r).toEqual({ outcome: 'wrong', submitted: true })
    for (const p of await openPages()) expect(p.passwordValues.every((v) => v === '')).toBe(true)
  }, 60_000)

  it('captcha on the login page: 2fa, the tab stays open, and its password field is EMPTY', async () => {
    const r = await run('/captcha')
    expect(r).toEqual({ outcome: '2fa', submitted: true })
    const open = (await openPages()).filter((p) => p.url === `${A}/login-captcha`)
    expect(open.length).toBeGreaterThan(0)
    for (const p of open) {
      expect(p.passwordValues.length).toBeGreaterThan(0)
      expect(p.passwordValues.every((v) => v === '')).toBe(true)
    }
  }, 60_000)

  it('a script-driven form that keeps the value, then shows a captcha: 2fa, the tab stays open, the field is EMPTY', async () => {
    expect(await run('/spa-captcha')).toEqual({ outcome: '2fa', submitted: true })
    const open = (await openPages()).filter((p) => p.url === `${A}/spa-captcha`)
    expect(open.length).toBeGreaterThan(0)
    for (const p of open) {
      expect(p.passwordValues.length).toBeGreaterThan(0)
      expect(p.passwordValues.every((v) => v === '')).toBe(true)
    }
  }, 60_000)

  describe('the page keeps the field after the submit and asks for a code (VAULTCLEARHIDDEN1229)', () => {
    /** Whether the kept field of each open tab on this path is empty. A flag: the value never gets into a test's output. */
    const keptEmpty = async (path: string): Promise<boolean[]> => Promise.all(observer!.contexts().flatMap((c) => c.pages())
      .filter((p) => p.url() === `${A}${path}`)
      .map((p) => p.evaluate(() => (window as unknown as { kept: HTMLInputElement }).kept.value === '')))

    it.each(['hidden', 'disabled', 'readonly', 'shown', 'removed', 'state', 'once'])('%s: emptied within the grace, 2fa, the tab stays open', async (how) => {
      clearedAfter.length = 0
      expect(await run(`/after-${how}`)).toEqual({ outcome: '2fa', submitted: true })
      expect(await keptEmpty(`/after-${how}`)).toEqual([true])
      expect(clearedAfter).toHaveLength(1)
      expect(clearedAfter[0]).toBeLessThanOrEqual(SUBMIT_GRACE_MS + 150)
    }, 60_000)

    it('the extra field in a hidden form: emptied, 2fa, the tab stays open', async () => {
      expect(await run('/after-company-hidden', { extra: { selector: '#company', value: COMPANY } })).toEqual({ outcome: '2fa', submitted: true })
      expect(await keptEmpty('/after-company-hidden')).toEqual([true])
    }, 60_000)

    it.each([['/after-stubborn', undefined], ['/after-company-stubborn', { selector: '#company', value: COMPANY }]])('%s: a page that keeps writing the value back: unknown, the tab is closed', async (path, extra) => {
      expect(await run(path, { extra })).toEqual({ outcome: 'unknown', submitted: true })
      expect(await keptEmpty(path)).toEqual([])
    }, 60_000)
  })

  it('a submit that does not navigate (XHR): the value reaches the site, and the field is empty within the grace', async () => {
    posts.length = 0; clearedAfter.length = 0
    await run('/xhr-login')
    expect(posts.filter((p) => p.path === '/api/xhr-login' && p.body.includes(SECRET))).toHaveLength(1)
    expect(clearedAfter).toHaveLength(1)
    expect(clearedAfter[0]).toBeLessThanOrEqual(SUBMIT_GRACE_MS + 150)
  }, 60_000)

  it('an image request before the login XHR does not empty the field early: the password still reaches the site', async () => {
    posts.length = 0
    await run('/late-xhr-login')
    expect(posts.filter((p) => p.path === '/api/xhr-login' && p.body.includes(SECRET))).toHaveLength(1)
  }, 60_000)

  it('a submit that sends nothing (client validation): the field is empty within the grace, not after the settle', async () => {
    clearedAfter.length = 0
    await run('/noreq-login')
    expect(clearedAfter).toHaveLength(1)
    expect(clearedAfter[0]).toBeLessThanOrEqual(SUBMIT_GRACE_MS + 150)
  }, 60_000)

  it('a wrong password: the outcome is wrong, the tab is closed, nothing left in a field', async () => {
    posts.length = 0
    const r = await run('/login', { password: 'not-the-password' })
    expect(r).toEqual({ outcome: 'wrong', submitted: true })
    expect(posts).toHaveLength(1)
    for (const p of await openPages()) expect(p.passwordValues.every((v) => v === '')).toBe(true)
    expect((await openPages()).filter((p) => p.url === `${A}/login`)).toEqual([])
  }, 60_000)

  it('the "could not log you on" wording next to the form again: wrong, not unknown (marveen#3756)', async () => {
    expect(await run('/form-fail-logon-form')).toEqual({ outcome: 'wrong', submitted: true })
  }, 60_000)

  it('a two-step login: the username first, then the password', async () => {
    posts.length = 0
    expect(await run('/two-step')).toEqual({ outcome: 'success', submitted: true })
    expect(posts.map((p) => p.path)).toEqual(['/two-step-user', '/login'])
  }, 60_000)

  it('a login form that renders seconds after the load: waited for, filled, success (VAULTFIELDWAIT1211)', async () => {
    posts.length = 0
    expect(await run('/late-form')).toEqual({ outcome: 'success', submitted: true })
    expect(posts.filter((p) => p.path === '/login' && p.body.includes(SECRET))).toHaveLength(1)
  }, 60_000)

  it('a two-step login whose password view renders seconds late: waited for, success (VAULTFIELDWAIT1211)', async () => {
    posts.length = 0
    expect(await run('/two-step-late')).toEqual({ outcome: 'success', submitted: true })
    expect(posts.map((p) => p.path)).toEqual(['/two-step-late-user', '/login'])
  }, 60_000)

  it('a late redirect to another origin that shows a username field: origin-mismatch, nothing typed there (VAULTORIGINRECHECK1229)', async () => {
    posts.length = 0
    bSaw.length = 0
    expect(await run('/late-leave-user')).toEqual({ outcome: 'origin-mismatch', submitted: false })
    expect(bSaw).toEqual([])
    expect(posts).toEqual([])
  }, 60_000)

  it('a late redirect to another origin that shows a whole login form: origin-mismatch, nothing typed (VAULTORIGINRECHECK1229)', async () => {
    posts.length = 0
    expect(await run('/late-leave-form')).toEqual({ outcome: 'origin-mismatch', submitted: false })
    expect(posts).toEqual([])
    expect((await openPages()).filter((p) => p.url.startsWith(B))).toEqual([])
  }, 60_000)

  it('a two-step login whose second view has no password field: no-form, and the username step is not a submit', async () => {
    posts.length = 0
    expect(await run('/two-step-noform')).toEqual({ outcome: 'no-form', submitted: false })
    expect(posts.map((p) => p.path)).toEqual(['/two-step-nopw'])
    expect(posts.some((p) => p.body.includes(SECRET))).toBe(false)
  }, 60_000)

  it('a page that leaves for another origin on input: refused, no POST anywhere, no success (N3)', async () => {
    posts.length = 0
    const r = await run('/toctou')
    expect(['origin-mismatch', 'unknown']).toContain(r.outcome)
    expect(posts.filter((p) => p.site === 'B')).toEqual([])
    expect(posts.filter((p) => p.body.includes(SECRET))).toEqual([])
  }, 60_000)

  // VAULTFILLLOCK1130 (Dani 87245): the password was already in a page that left its origin on input, so the result
  // reports it as submitted and the caller locks the entry instead of a cool-down after which it would type it again.
  // The page starts the navigation to another origin on input and holds its thread until it has committed, so the
  // origin check right after the fill sees the other origin. The password was already in the page: reported as
  // submitted, and the caller locks.
  it('a page that leaves for another origin on input: origin-mismatch after the fill, reported as submitted', async () => {
    posts.length = 0
    expect(await run('/toctou-busy')).toEqual({ outcome: 'origin-mismatch', submitted: true })
    expect(posts.filter((p) => p.site === 'B')).toEqual([])
  }, 60_000)

  it('a page that leaves on the password input and arrives late: the call that throws is still an origin-mismatch', async () => {
    posts.length = 0
    expect(await run('/password-leaves-late', { timeoutMs: 6000 })).toEqual({ outcome: 'origin-mismatch', submitted: true })
    expect(posts).toEqual([])
  }, 60_000)

  it('a start page on another origin that does not finish loading: unknown, nothing typed', async () => {
    posts.length = 0
    expect(await fill({ cdpEndpoint: cdp, origin: A, loginUrl: `${B}/start-hangs`, username: USER, password: SECRET, timeoutMs: 3000 }))
      .toEqual({ outcome: 'unknown', submitted: false })
    expect(posts).toEqual([])
  }, 60_000)

  // The page leaves on the username's input: the gate before the password fill refuses, nothing secret was typed, so
  // it is not reported as submitted (a cool-down for the caller, not a lock).
  it('a page that leaves for another origin on the username input: origin-mismatch before the fill, not submitted', async () => {
    posts.length = 0
    expect(await run('/user-leaves')).toEqual({ outcome: 'origin-mismatch', submitted: false })
    expect(posts.filter((p) => p.body.includes(SECRET))).toEqual([])
  }, 60_000)

  // The fill does not finish (the page's input handler holds the thread past the deadline): the error after the
  // password went in is reported as submitted, through the catch.
  it('a fill that does not finish: unknown, reported as submitted', async () => {
    posts.length = 0
    expect(await run('/fill-hang', { timeoutMs: 4000 })).toEqual({ outcome: 'unknown', submitted: true })
  }, 60_000)

  it('a frame that goes away while the password is filled in: unknown, reported as submitted', async () => {
    posts.length = 0
    expect(await run('/detach')).toEqual({ outcome: 'unknown', submitted: true })
    expect(posts.filter((p) => p.body.includes(SECRET))).toEqual([])
  }, 60_000)

  describe('the extra field (a company id)', () => {
    const extra = { selector: '#company', value: COMPANY }
    const companyValues = async (url: string): Promise<string[]> => {
      const out: string[] = []
      for (const ctx of observer!.contexts()) for (const p of ctx.pages()) {
        if (p.url() !== url) continue
        out.push(...await p.locator('#company').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value)).catch(() => []))
      }
      return out
    }

    it('one page with three fields: all three reach the site in one POST, success', async () => {
      posts.length = 0
      expect(await run('/company', { extra })).toEqual({ outcome: 'success', submitted: true })
      expect(posts).toHaveLength(1)
      expect(new URLSearchParams(posts[0]!.body).get('c')).toBe(COMPANY)
    }, 60_000)

    it('without the extra value the same site does not log in', async () => {
      posts.length = 0
      expect((await run('/company')).outcome).toBe('wrong')
    }, 60_000)

    it('a selector that matches nothing visible: no-form, nothing typed, no POST', async () => {
      posts.length = 0
      expect(await run('/login', { extra })).toEqual({ outcome: 'no-form', submitted: false })
      expect(posts).toEqual([])
    }, 60_000)

    it('a two-step login: the extra field goes with the username step', async () => {
      posts.length = 0
      expect(await run('/two-step-company', { extra })).toEqual({ outcome: 'success', submitted: true })
      expect(posts.map((p) => p.path)).toEqual(['/two-step-company-user', '/login-company'])
      expect(new URLSearchParams(posts[0]!.body).get('c')).toBe(COMPANY)
    }, 60_000)

    it('a two-step login that asks for it only with the password: filled on the password step', async () => {
      posts.length = 0
      expect(await run('/two-step-company-later', { extra })).toEqual({ outcome: 'success', submitted: true })
      expect(posts.map((p) => p.path)).toEqual(['/two-step-company-later-user', '/login-company'])
    }, 60_000)

    it('a two-step login where it is on neither step: no-form, the password is not typed', async () => {
      posts.length = 0
      expect(await run('/two-step', { extra })).toEqual({ outcome: 'no-form', submitted: false })
      expect(posts.some((p) => p.body.includes(SECRET))).toBe(false)
    }, 60_000)

    // Szotasz #3379: the extra value gets the password's origin gate right before it is typed.
    it('one page that leaves for another origin on the username input: origin-mismatch, nothing reaches the other origin', async () => {
      posts.length = 0; bSaw.length = 0
      expect(await run('/company-user-leaves', { extra })).toEqual({ outcome: 'origin-mismatch', submitted: false })
      expect(bSaw).toEqual([])
      expect(posts.filter((p) => p.site === 'B')).toEqual([])
      expect(posts.some((p) => p.body.includes(COMPANY) || p.body.includes(SECRET))).toBe(false)
    }, 60_000)

    it('a two-step login that leaves for another origin on the username input: origin-mismatch, nothing reaches the other origin', async () => {
      posts.length = 0; bSaw.length = 0
      expect(await run('/two-step-company-user-leaves', { extra })).toEqual({ outcome: 'origin-mismatch', submitted: false })
      expect(bSaw).toEqual([])
      expect(posts.filter((p) => p.site === 'B')).toEqual([])
      expect(posts.some((p) => p.body.includes(COMPANY) || p.body.includes(SECRET))).toBe(false)
    }, 60_000)

    it('a page that leaves on the extra field\'s own input: origin-mismatch after the fill, reported as submitted', async () => {
      posts.length = 0
      expect(await run('/company-extra-leaves', { extra })).toEqual({ outcome: 'origin-mismatch', submitted: true })
      expect(posts.filter((p) => p.site === 'B')).toEqual([])
      expect(posts.some((p) => p.body.includes(SECRET))).toBe(false)
    }, 60_000)

    it('a page that leaves on the extra field\'s input and arrives late: the call that throws is still an origin-mismatch', async () => {
      posts.length = 0
      expect(await run('/company-extra-leaves-late', { extra, timeoutMs: 6000 })).toEqual({ outcome: 'origin-mismatch', submitted: true })
      expect(posts).toEqual([])
    }, 60_000)

    it.each([['another page of its OWN origin', '/company-extra-reloads-late'], ['a page that does not load', '/company-extra-breaks-late']])('a page that goes to %s on that input: the call that throws stays unknown', async (_what, path) => {
      posts.length = 0
      expect(await run(path, { extra, timeoutMs: 6000 })).toEqual({ outcome: 'unknown', submitted: true })
      expect(posts).toEqual([])
    }, 60_000)

    it('a page that keeps the values and shows a captcha: 2fa, the tab stays open, the extra field is EMPTY', async () => {
      expect(await run('/company-captcha', { extra })).toEqual({ outcome: '2fa', submitted: true })
      const vals = await companyValues(`${A}/company-captcha`)
      expect(vals.length).toBeGreaterThan(0)
      expect(vals.every((v) => v === '')).toBe(true)
    }, 60_000)
  })

  // ISSUE3756WEBLOGIN1222 (marveen#3756): a wrong username selector used to be skipped in silence, and the password went
  // out with an empty username.
  describe('the username field the entry names', () => {
    it('it is not on the page: no-user-field, the password is not typed, no POST, the tab is closed', async () => {
      posts.length = 0
      // Earlier 2FA tests leave their tab open on purpose, so the tabs are counted, not expected to be none.
      const before = (await openPages()).length
      expect(await run('/login', { userSelector: '#txtUserName' })).toEqual({ outcome: 'no-user-field', submitted: false })
      expect(posts).toEqual([])
      expect(await openPages()).toHaveLength(before)
    }, 60_000)

    it('it is not on a page with an extra field: no-user-field, the extra value is not typed either', async () => {
      posts.length = 0
      expect(await run('/company', { userSelector: '#txtUserName', extra: { selector: '#company', value: COMPANY } }))
        .toEqual({ outcome: 'no-user-field', submitted: false })
      expect(posts).toEqual([])
    }, 60_000)

    it('it is on the page: filled, success', async () => {
      posts.length = 0
      expect(await run('/login', { userSelector: 'input[name="u"]' })).toEqual({ outcome: 'success', submitted: true })
      expect(new URLSearchParams(posts[0]!.body).get('u')).toBe(USER)
    }, 60_000)

    it('the entry names none and the form has none (password only): the password is submitted, as before', async () => {
      posts.length = 0
      expect(await run('/password-only')).toEqual({ outcome: 'success', submitted: true })
      expect(posts).toHaveLength(1)
    }, 60_000)
  })

  it('a page with no login form: no-form, nothing typed', async () => {
    posts.length = 0
    expect(await run('/noform')).toEqual({ outcome: 'no-form', submitted: false })
    expect(posts).toEqual([])
  }, 60_000)

  it('no browser on the endpoint: browser-unavailable', async () => {
    const dead = await freePort()
    expect(await fill({ cdpEndpoint: `http://127.0.0.1:${dead}`, origin: A, loginUrl: `${A}/login`, username: USER, password: SECRET, timeoutMs: 5000 }))
      .toEqual({ outcome: 'browser-unavailable', submitted: false })
  }, 30_000)

  it('the site answers the submit with the bare form again: unknown, and submitted is true (the caller locks)', async () => {
    posts.length = 0
    expect(await run('/silent')).toEqual({ outcome: 'unknown', submitted: true })
    expect(posts.filter((p) => p.path === '/login-silent' && p.body.includes(SECRET))).toHaveLength(1)
    for (const p of await openPages()) expect(p.passwordValues.every((v) => v === '')).toBe(true)
  }, 60_000)

  // VAULTFALSESUCCESS1211: success only for a login the page confirms. A next page without a password field used to be
  // success whatever it said.
  it.each([
    ['an error page in words the old pattern did not know', '/form-fail-unknown-words'],
    ['an error page in words the old pattern knew (it was read only next to a password field)', '/form-fail-known-words'],
    ['an identity provider error page (a used one-time request)', '/form-fail-idp'],
    ['back on the app origin with an error and no session', '/form-fail-back-error'],
    ['the "could not log you on" wording (marveen#3756)', '/form-fail-logon'],
    ['a script login that replaces the form with an error', '/spa-fail'],
  ])('no password field after the submit, but %s: unknown, submitted (the caller locks)', async (_name, path) => {
    const r = await run(path)
    expect(r).toEqual({ outcome: 'unknown', submitted: true })
    expect(lastSeen).toMatchObject({ passwordField: false, secondFactor: false, failureText: true })
  }, 60_000)

  it('started from the app on another origin, back on it signed out (a sign-in link, no error words): unknown', async () => {
    const r = await fill({ cdpEndpoint: cdp, origin: A, loginUrl: `${B}/start-fail-back-signedout`, username: USER, password: SECRET, timeoutMs: 30_000 })
    expect(r).toEqual({ outcome: 'unknown', submitted: true })
    expect(lastSeen).toMatchObject({ origin: B, backOnStart: true, failureText: false, signInControl: true })
  }, 60_000)

  // Samu #3475: a signed-out page whose sign-in button has a longer label.
  it('a signed-out page whose button reads "Belépés Ügyfélkapuval" (no field, no error words): unknown', async () => {
    const r = await run('/form-fail-signedout-long')
    expect(r).toEqual({ outcome: 'unknown', submitted: true })
    expect(lastSeen).toMatchObject({ passwordField: false, failureText: false, signInControl: true })
  }, 60_000)

  // Dani #3475: a password field only in a frame of another origin still asks for a password.
  it('a page with a password field only in a frame of another origin: unknown, not success', async () => {
    const r = await run('/form-fail-foreign-frame')
    expect(r).toEqual({ outcome: 'unknown', submitted: true })
    expect(lastSeen).toMatchObject({ passwordField: true, signInControl: false })
  }, 60_000)

  it.each([
    ['a same-origin app page whose menu says "Hibák" and "Kijelentkezés"', '/form-ok-menu', null],
    ['a script login that replaces the form with the app on the same URL', '/spa-ok', null],
    ['started from the app on another origin, back on it signed in', '/form-ok-back-home', `/start-ok-back-home`],
    ['a signed-in page with its own login links ("Bejelentkezési napló", "Belépési adatok", "Login history")', '/form-ok-login-links', null],
  ])('a confirmed login stays success: %s', async (_name, path, start) => {
    const r = start
      ? await fill({ cdpEndpoint: cdp, origin: A, loginUrl: `${B}${start}`, username: USER, password: SECRET, timeoutMs: 30_000 })
      : await run(path)
    expect(r).toEqual({ outcome: 'success', submitted: true })
    expect(lastSeen).toMatchObject({ passwordField: false, failureText: false, signInControl: false })
  }, 60_000)

  // KNOWN LIMIT, stated (VAULTFALSESUCCESS1211 (i)): a signed-in page that reports failed attempts in the words of a
  // failed login is read as one. The attempt is unknown and locks the entry; the owner unlocks it (the reason says what
  // the page showed). This test pins today's behaviour so a change to it is a visible decision.
  it('KNOWN LIMIT: a signed-in page with a "Sikertelen bejelentkezési kísérletek: 0" box is unknown (the entry locks)', async () => {
    const r = await run('/form-ok-security-box')
    expect(r).toEqual({ outcome: 'unknown', submitted: true })
    expect(lastSeen).toMatchObject({ passwordField: false, failureText: true, signInControl: false })
  }, 60_000)

  it('what the page showed is reported as an origin and flags only: no path, query, username or password', async () => {
    await run('/form-fail-back-error')
    expect(Object.keys(lastSeen!).sort()).toEqual(['backOnStart', 'failureText', 'navigated', 'origin', 'passwordField', 'secondFactor', 'signInControl'])
    expect(lastSeen!.origin).toBe(B)
    const text = JSON.stringify(lastSeen)
    for (const s of [SECRET, USER, 'callback', 'access_denied']) expect(text).not.toContain(s)
  }, 60_000)

  it('the login page does not load (an error before anything is typed): unknown, and submitted is false', async () => {
    posts.length = 0
    const dead = await freePort()
    expect(await run('/login', { origin: `http://127.0.0.1:${dead}`, loginUrl: `http://127.0.0.1:${dead}/login`, timeoutMs: 10_000 }))
      .toEqual({ outcome: 'unknown', submitted: false })
    expect(posts).toEqual([])
  }, 30_000)
})

describe('the filler refuses to run under Playwright\'s debug log', () => {
  it.each(['*', 'pw*', 'pw:api', 'pw:protocol', 'x,pw:*', 'pw:*', 'app:*, pw:channel', '*,-pw:*', 'express:*'])('DEBUG=%s: browser-unavailable, no connection attempted', async (dbg) => {
    const saved = process.env.DEBUG
    process.env.DEBUG = dbg
    let connected = 0
    try {
      const r = await fillWebLogin(
        { cdpEndpoint: 'http://127.0.0.1:1', origin: 'https://a.example', loginUrl: 'https://a.example/', username: 'u', password: SECRET },
        async () => { connected++; throw new Error('no') },
      )
      expect(r).toEqual({ outcome: 'browser-unavailable', submitted: false })
      expect(connected).toBe(0)
    } finally {
      if (saved === undefined) delete process.env.DEBUG
      else process.env.DEBUG = saved
    }
  })
})

describe('the debug and submit-request rules (pure)', () => {
  it('only an unset or empty DEBUG lets the filler run', () => {
    for (const d of [undefined, '', '  ']) expect(playwrightDebugOn(d), String(d)).toBe(false)
    for (const d of ['*', 'pw*', '-pw:*', 'express:*']) expect(playwrightDebugOn(d), d).toBe(true)
  })
  it('a submit request is a page load or a non-GET XHR/fetch; never an image, a favicon or a beacon', () => {
    expect(isSubmitRequest('document', 'GET')).toBe(true)
    expect(isSubmitRequest('document', 'POST')).toBe(true)
    expect(isSubmitRequest('xhr', 'POST')).toBe(true)
    expect(isSubmitRequest('fetch', 'PUT')).toBe(true)
    for (const [t, m] of [['image', 'GET'], ['ping', 'POST'], ['fetch', 'GET'], ['other', 'GET'], ['stylesheet', 'GET']]) expect(isSubmitRequest(t!, m!), `${t} ${m}`).toBe(false)
  })
})
