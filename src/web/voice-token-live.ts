// VOICES2-1204 (step B): the live wiring of the voice token server: the install's settings, the vault, the network
// and the action log behind voice-token-server.ts. Nothing here is under test with the real pieces: the rules live
// in voice-token.ts and voice-token-server.ts, which take these as arguments.

import { recordAction } from '../action-log.js'
import { MAIN_AGENT_ID } from '../config.js'
import { getEffectiveSettingValue } from '../settings-store.js'
import { mxdDashCall } from './mxd-dash.js'
import { getSecret } from './vault.js'
import { issueVoiceToken, liveVoiceProviders, VOICE_PROVIDER_ADAPTERS, type VoiceFetch } from './voice-token.js'
import { startVoiceTokenServer } from './voice-token-server.js'

/** One provider call may take this long. */
const PROVIDER_TIMEOUT_MS = 10_000

const setting = (key: string): string => String(getEffectiveSettingValue(key) ?? '')

const providerFetch: VoiceFetch = async (url, init) => {
  const res = await fetch(url, { method: init.method, headers: init.headers, body: init.body, signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) })
  return { status: res.status, json: () => res.json() as Promise<unknown> }
}

/** Starts the loop for this dashboard process. With no provider configured it asks nobody and does nothing. */
export function startLiveVoiceTokenServer(): { stop: () => void } {
  const base = { adapters: VOICE_PROVIDER_ADAPTERS, setting, secret: getSecret }
  return startVoiceTokenServer({
    call: (request, timeoutMs) => mxdDashCall(request, { timeoutMs }),
    enabled: () => liveVoiceProviders(base).length > 0,
    issue: (req) => issueVoiceToken(req, { ...base, fetch: providerFetch }),
    mainAgentId: MAIN_AGENT_ID,
    record: (agent, provider) => {
      recordAction('voice_token_issued', `Live voice token issued for ${agent} (${provider})`, { agent, provider }, agent)
    },
  })
}
