// GMAILSENDDRAFT1201, review 6154447019 (required 2 (a)): the Gmail draft sender's credential (an OAuth client and a
// refresh token with gmail.compose, which can send as the owner) is used ONLY here, in the dashboard process. The two
// vault entries carry the `mail-send-` prefix, so no generic vault path serves, resolves or binds them
// (isMailSendSecretId). This route exchanges the refresh token with Google and hands the caller a short-lived access
// token; the client secret and the refresh token never leave the process.
//
// Who may ask: the shared dashboard token (the main agent runs scripts/gmail-send-draft.py with it) or an owner
// session; never a sub-agent's OWN token, an approver, a colleague or a device key. Limit, said plainly: the shared
// token is also readable by the sub-agents, so a holder of it can get an access token (one hour at most) through this
// route; the long-lived credential stays out of reach. Every issue is logged (principal only, never the token).

export const MAIL_SEND_GMAIL_CLIENT_ID = 'mail-send-gmail-client'
export const MAIL_SEND_GMAIL_REFRESH_ID = 'mail-send-gmail-refresh'
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'

export class MailSendTokenError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message) }
}

export interface MailSendTokenDeps {
  getSecret: (id: string) => string | null
  /** The token endpoint call; the real one is fetch with no redirect and a time limit. */
  post: (url: string, form: string) => Promise<{ status: number; body: unknown }>
}

/** Which callers may ask for the token: the shared token (no own agent) or an owner session. */
export function mayRequestMailSendToken(auth: { kind?: string; tokenAgent?: string | null } | null | undefined): boolean {
  if (!auth) return false
  if (auth.kind === 'session') return true
  return auth.kind === 'token' && !auth.tokenAgent
}

/** The exchange: the client JSON (plain, or Google's download with "installed"/"web") and the refresh token from the
 *  vault, in-process; a short-lived access token out. Never logs or returns the secret or the refresh token. */
export async function issueMailSendToken(deps: MailSendTokenDeps): Promise<{ access_token: string; expires_in: number | null }> {
  const clientRaw = deps.getSecret(MAIL_SEND_GMAIL_CLIENT_ID)
  const refresh = deps.getSecret(MAIL_SEND_GMAIL_REFRESH_ID)
  if (!clientRaw || !refresh) {
    throw new MailSendTokenError(409, 'not-configured',
      `the vault entries ${MAIL_SEND_GMAIL_CLIENT_ID} and ${MAIL_SEND_GMAIL_REFRESH_ID} are not both set`)
  }
  let cid = '', secret = ''
  try {
    const raw = JSON.parse(clientRaw) as Record<string, unknown>
    const c = ((raw.installed ?? raw.web ?? raw) as Record<string, unknown>)
    cid = typeof c.client_id === 'string' ? c.client_id : ''
    secret = typeof c.client_secret === 'string' ? c.client_secret : ''
  } catch { /* handled below */ }
  if (!cid || !secret) throw new MailSendTokenError(409, 'bad-client', `${MAIL_SEND_GMAIL_CLIENT_ID} is not an OAuth client JSON`)
  const form = new URLSearchParams({ client_id: cid, client_secret: secret, grant_type: 'refresh_token', refresh_token: refresh }).toString()
  let out: { status: number; body: unknown }
  try {
    out = await deps.post(GOOGLE_TOKEN_URL, form)
  } catch {
    throw new MailSendTokenError(502, 'no-answer', 'the token endpoint gave no answer')
  }
  const b = (out.body && typeof out.body === 'object') ? out.body as Record<string, unknown> : {}
  if (out.status !== 200 || typeof b.access_token !== 'string' || !b.access_token) {
    throw new MailSendTokenError(502, 'exchange-failed', `the token endpoint refused the exchange (HTTP ${out.status})`)
  }
  return { access_token: b.access_token, expires_in: typeof b.expires_in === 'number' ? b.expires_in : null }
}

/** The real token endpoint call: no redirect, 30 s limit. */
export async function postTokenForm(url: string, form: string): Promise<{ status: number; body: unknown }> {
  const r = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form,
    redirect: 'error', signal: AbortSignal.timeout(30_000),
  })
  let body: unknown = null
  try { body = await r.json() } catch { body = null }
  return { status: r.status, body }
}
