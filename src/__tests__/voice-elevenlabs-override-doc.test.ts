import { describe, it, expect } from 'vitest'
import { getSettingDefinition } from '../config-registry.js'

// GROMZOVOICEIOSADAPT1208 (Marveen 93675, decision (a)): the apps send the call's language as the ElevenLabs agent's
// one override, so whoever sets an agent id must know the agent has to allow it, or every ElevenLabs call ends at once.
describe('ElevenLabs agent settings name the language override the apps need', () => {
  it.each(['VOICE_LIVE_ELEVENLABS_AGENT_ID', 'VOICE_LIVE_ELEVENLABS_MAIN_AGENT_ID'])('%s', (key) => {
    const def = getSettingDefinition(key)
    expect(def?.description).toContain('platform_settings.overrides.conversation_config_override.agent.language')
  })
})
