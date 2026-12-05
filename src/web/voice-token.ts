// VOICES2-1204 (step B): the install's short-lived token issuer for the app's live voice mode.
//
// The owner's paired device asks through marveen-mxd; this module turns that request into a short-lived provider
// token made from the provider key in the vault. The provider is SELECTABLE: every provider is one adapter behind
// one interface, and the install's settings say which ones are live and which is the default.
//
// THE KEY AND THE TOKEN. In this module:
//   - the vault key is read only at the moment of a mint, handed to the adapter, and never returned, logged, put in
//     an error or stored; an adapter result that contains the key is refused (it is never what a client may get);
//   - the token is never logged and never put in an error or in the action log;
//   - every failure is a fixed code, never provider bytes.

/** What the app needs to open one live session. */
export interface VoiceTokenGrant {
  provider: string
  token: string
  /** Seconds the token may still be used to START a session, when the provider says so. */
  expiresInS?: number
  /** Non-secret connection facts the client needs (a session id, a region host). Strings only. */
  connect: Record<string, string>
}

export type VoiceTokenFailure =
  | 'voice_off' // no provider is live on this install
  | 'provider_not_enabled' // the named provider is not live here
  | 'no_key' // the provider has no key in the vault
  | 'provider_refused' // the provider answered with an error
  | 'provider_unreachable'
  | 'provider_bad_reply' // not the documented shape, or it carried the key

export class VoiceTokenError extends Error {
  readonly code: VoiceTokenFailure
  constructor(code: VoiceTokenFailure) {
    super(`voice token: ${code}`)
    this.name = 'VoiceTokenError'
    this.code = code
  }
}

/** One HTTP call as an adapter sees it: tests pass a fake, nothing here reaches the network on its own. */
export type VoiceFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) =>
  Promise<{ status: number; json: () => Promise<unknown> }>

/** One provider. `mint` throws a VoiceTokenError, never anything that carries provider bytes. */
export interface VoiceProviderAdapter {
  /** The name in settings, in the app's selector and in a request: [a-z0-9-]. */
  readonly id: string
  /** Whether the install has what this provider needs besides the key (an agent id, a model). */
  configured(setting: (key: string) => string): boolean
  /** The vault id of this provider's key, from the install's settings; '' when none is named. */
  secretId(setting: (key: string) => string): string
  /** `main`: the request is for the install's main agent's voice mode (the caller decides it from the agent's slug,
   *  never from anything the client sent besides that slug). */
  mint(args: { key: string; agent: string; main: boolean; setting: (key: string) => string; fetch: VoiceFetch }): Promise<VoiceTokenGrant>
}

export const VOICE_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/

export interface VoiceTokenDeps {
  adapters: readonly VoiceProviderAdapter[]
  /** The effective value of a setting ('' when unset). */
  setting: (key: string) => string
  /** The vault: the secret under an id, or null. */
  secret: (id: string) => string | null
  fetch: VoiceFetch
}

/** The providers that are live on this install: configured AND with a key in the vault. In adapter order. */
export function liveVoiceProviders(deps: Pick<VoiceTokenDeps, 'adapters' | 'setting' | 'secret'>): string[] {
  return deps.adapters.filter((a) => {
    if (!a.configured(deps.setting)) return false
    const id = a.secretId(deps.setting)
    return id !== '' && (deps.secret(id) ?? '').trim() !== ''
  }).map((a) => a.id)
}

/** The provider a request gets: the one it names when that one is live, else the install's default
 *  (VOICE_LIVE_PROVIDER) when live, else the first live one. A named provider that is not live is refused: the
 *  request never falls over to another provider's account without the owner having chosen it. */
export function pickVoiceProvider(requested: string | undefined, deps: Pick<VoiceTokenDeps, 'adapters' | 'setting' | 'secret'>): string {
  const live = liveVoiceProviders(deps)
  if (live.length === 0) throw new VoiceTokenError('voice_off')
  if (requested !== undefined && requested !== '') {
    if (!live.includes(requested)) throw new VoiceTokenError('provider_not_enabled')
    return requested
  }
  const def = deps.setting('VOICE_LIVE_PROVIDER').trim()
  return live.includes(def) ? def : live[0]
}

/** Mint one grant for one agent. The grant never contains the vault key. */
export async function issueVoiceToken(req: { agent: string; main?: boolean; provider?: string }, deps: VoiceTokenDeps): Promise<VoiceTokenGrant> {
  const id = pickVoiceProvider(req.provider, deps)
  const adapter = deps.adapters.find((a) => a.id === id)
  if (!adapter) throw new VoiceTokenError('provider_not_enabled')
  const key = (deps.secret(adapter.secretId(deps.setting)) ?? '').trim()
  if (key === '') throw new VoiceTokenError('no_key')
  let grant: VoiceTokenGrant
  try {
    grant = await adapter.mint({ key, agent: req.agent, main: req.main === true, setting: deps.setting, fetch: deps.fetch })
  } catch (err) {
    // Only this module's own codes leave; anything else (a network error with a URL in it) becomes one fixed code.
    throw err instanceof VoiceTokenError ? err : new VoiceTokenError('provider_unreachable')
  }
  if (!grantOk(grant, id, key)) throw new VoiceTokenError('provider_bad_reply')
  return grant
}

/** A grant a client may get: this provider's, a non-empty token, string-only connect facts, and the vault key
 *  nowhere in it (an adapter that hands the key back, whole or inside another value, is refused). */
function grantOk(g: VoiceTokenGrant, provider: string, key: string): boolean {
  if (!g || g.provider !== provider || typeof g.token !== 'string' || g.token === '') return false
  if (g.expiresInS !== undefined && !(Number.isInteger(g.expiresInS) && g.expiresInS > 0)) return false
  if (!g.connect || typeof g.connect !== 'object' || Array.isArray(g.connect)) return false
  const values = [g.token, ...Object.keys(g.connect), ...Object.values(g.connect)]
  return values.every((v) => typeof v === 'string' && !v.includes(key))
}

// ---------------------------------------------------------------------------------------------------------------
// ElevenLabs (the first adapter). From the public API reference as read on 2026-12-05, and measured the same day
// on the owner's own account (VOICES2-1204, card comment 38044; the main agent ran the calls):
//   GET /v1/convai/conversation/token?agent_id=...  with the key in `xi-api-key`  ->  200 { token, conversation_id }
// The token is a JWT; its `exp` was 900 s ahead and it has no `iat`. The grant's expiry is read from the token's
// own `exp` and left out when the token is not such a JWT: the client then learns it from the provider's refusal.
// Measured too: a client override of a field the agent does not allow closes the session (code 1008), so what
// the session may do is fixed by the agent on the provider's side, not by the client.
//
// TWO provider agents (Geri's proposal, VOICES2-1204 card): VOICE_LIVE_ELEVENLABS_AGENT_ID has the team-task tool
// only and serves every agent; VOICE_LIVE_ELEVENLABS_MAIN_AGENT_ID also has the propose-decision tool and is used
// ONLY for the main agent's voice mode. So a voice session of any other agent cannot propose a decision whatever
// the app does: the tool is not on the provider agent its token is for. Without the main one set, the main agent
// gets the team-task-only agent too (the safe direction).
// ---------------------------------------------------------------------------------------------------------------

/** Whole seconds until a JWT's own `exp`, or undefined when the text is not a JWT with a numeric `exp` still ahead.
 *  The token is NOT verified here (the provider signs it for itself): this only tells the client how long it has. */
export function jwtSecondsLeft(token: string, nowMs: number): number | undefined {
  const parts = token.split('.')
  if (parts.length !== 3) return undefined
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown } | null
    const exp = claims && typeof claims.exp === 'number' && Number.isFinite(claims.exp) ? claims.exp : undefined
    if (exp === undefined) return undefined
    const left = Math.floor(exp - nowMs / 1000)
    return left > 0 ? left : undefined
  } catch {
    return undefined
  }
}

export const ELEVENLABS_API = 'https://api.elevenlabs.io'
export const ELEVENLABS_KEY_HEADER = 'xi-api-key'
/** An ElevenLabs agent id as the reference shows it (agent_...). */
const ELEVENLABS_AGENT_ID_RE = /^agent_[A-Za-z0-9]{8,64}$/

export const elevenLabsVoice: VoiceProviderAdapter = {
  id: 'elevenlabs',
  configured: (setting) => ELEVENLABS_AGENT_ID_RE.test(setting('VOICE_LIVE_ELEVENLABS_AGENT_ID').trim()),
  secretId: (setting) => setting('VOICE_LIVE_ELEVENLABS_VAULT_ID').trim(),
  async mint({ key, main, setting, fetch }) {
    const mainId = setting('VOICE_LIVE_ELEVENLABS_MAIN_AGENT_ID').trim()
    const agentId = main && mainId !== '' ? mainId : setting('VOICE_LIVE_ELEVENLABS_AGENT_ID').trim()
    if (!ELEVENLABS_AGENT_ID_RE.test(agentId)) throw new VoiceTokenError('provider_not_enabled')
    let res: { status: number; json: () => Promise<unknown> }
    try {
      res = await fetch(`${ELEVENLABS_API}/v1/convai/conversation/token?agent_id=${encodeURIComponent(agentId)}`,
        { method: 'GET', headers: { [ELEVENLABS_KEY_HEADER]: key } })
    } catch {
      throw new VoiceTokenError('provider_unreachable')
    }
    if (res.status !== 200) throw new VoiceTokenError('provider_refused')
    let body: unknown
    try { body = await res.json() } catch { throw new VoiceTokenError('provider_bad_reply') }
    const b = body as { token?: unknown; conversation_id?: unknown } | null
    if (!b || typeof b.token !== 'string' || b.token === '' || typeof b.conversation_id !== 'string' || b.conversation_id === '') {
      throw new VoiceTokenError('provider_bad_reply')
    }
    const expiresInS = jwtSecondsLeft(b.token, Date.now())
    return { provider: 'elevenlabs', token: b.token, ...(expiresInS === undefined ? {} : { expiresInS }), connect: { conversation_id: b.conversation_id } }
  },
}

/** Every provider this build knows, in the order the app's selector shows them. */
export const VOICE_PROVIDER_ADAPTERS: readonly VoiceProviderAdapter[] = [elevenLabsVoice]
