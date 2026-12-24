// VOICES2-1204 (step B): the live wiring of the voice token server: the install's settings, the vault, the network
// and the action log behind voice-token-server.ts. Nothing here is under test with the real pieces: the rules live
// in voice-token.ts and voice-token-server.ts, which take these as arguments.

import { recordAction } from '../action-log.js'
import { APP_TZ, BOT_NAME, MAIN_AGENT_ID } from '../config.js'
import { logConfigChange } from '../db.js'
import { notifyOwner } from '../notify.js'
import { clearOverride, getEffectiveSettingSource, getEffectiveSettingValue, setOverride } from '../settings-store.js'
import { listAgentNames, readAgentDisplayName } from './agent-config.js'
import { mxdDashCall } from './mxd-dash.js'
import { getSecret } from './vault.js'
import { buildCallContext, issueVoiceToken, liveVoiceProviders, VOICE_PROVIDER_ADAPTERS, type VoiceCallContext, type VoiceFetch } from './voice-token.js'
import { buildVoiceOptions, newVoiceListCache } from './voice-options.js'
import { buildVoiceOptionsV2, elevenLabsSavedVoice, newVoiceListsCache, providerLists } from './voice-options-v2.js'
import { newVoiceSaveState, saveVoiceSettings } from './voice-settings-save.js'
import { startVoiceTokenServer } from './voice-token-server.js'

/** One provider call may take this long. */
const PROVIDER_TIMEOUT_MS = 10_000

const setting = (key: string): string => String(getEffectiveSettingValue(key) ?? '')

const providerFetch: VoiceFetch = async (url, init) => {
  const res = await fetch(url, { method: init.method, headers: init.headers, body: init.body, signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) })
  return { status: res.status, json: () => res.json() as Promise<unknown> }
}

/** The call's context, read at the mint (the rule is buildCallContext's, under test there). */
const callContext = (agent: string): VoiceCallContext =>
  buildCallContext(agent, { mainId: MAIN_AGENT_ID, botName: BOT_NAME, listAgents: listAgentNames, displayName: readAgentDisplayName, nowMs: Date.now(), timeZone: APP_TZ })

/** Starts the loop for this dashboard process. With no provider configured it asks nobody and does nothing. */
export function startLiveVoiceTokenServer(): { stop: () => void } {
  const base = { adapters: VOICE_PROVIDER_ADAPTERS, setting, secret: getSecret }
  // One ElevenLabs list cache for this process, bound to the key's fingerprint inside (voice-options.ts).
  const cache = newVoiceListCache()
  const lists = newVoiceListsCache()
  const saveState = newVoiceSaveState()
  const listDeps = { ...base, fetch: providerFetch, nowMs: Date.now, cache, lists }
  return startVoiceTokenServer({
    call: (request, timeoutMs) => mxdDashCall(request, { timeoutMs }),
    enabled: () => liveVoiceProviders(base).length > 0,
    issue: (req) => issueVoiceToken(req, { ...base, fetch: providerFetch, call: callContext, savedVoice: (a) => elevenLabsSavedVoice(a, listDeps) }),
    options: () => buildVoiceOptions({ ...base, fetch: providerFetch, nowMs: Date.now, cache }),
    optionsV2: (req) => buildVoiceOptionsV2(req, listDeps),
    save: (ask) => saveVoiceSettings(ask, {
      ...base,
      stored: (key) => {
        const s = getEffectiveSettingSource(key)
        return { value: String(s.value ?? ''), overridden: s.source === 'override' }
      },
      write: (key, value) => setOverride(key, value),
      clear: (key) => clearOverride(key),
      lists: (provider, key) => providerLists(provider, key, listDeps),
      notify: (text) => notifyOwner(text),
      logChange: (key, oldValue, newValue, actor) => logConfigChange(key, oldValue, newValue, actor),
      nowMs: Date.now,
      timeZone: APP_TZ,
      state: saveState,
    }),
    mainAgentId: MAIN_AGENT_ID,
    record: (agent, provider) => {
      recordAction('voice_token_issued', `Live voice token issued for ${agent} (${provider})`, { agent, provider }, agent)
    },
  })
}
