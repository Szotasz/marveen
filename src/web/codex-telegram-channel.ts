// CODEXTGREPLY1216: whether an agent's channel is its own Telegram bot, readable from the render side
// (agent-scaffold.ts, routes/agents.ts) without importing agent-process.ts, which imports agent-scaffold.ts.
import { join } from 'node:path'
import { CHANNEL_PROVIDER } from '../config.js'
import { channelStateDir, readChannelToken, type ChannelProviderType } from '../channel-provider.js'
import { agentDir, readAgentChannelProvider, readAgentEngineConfigSafe } from './agent-config.js'

/** The provider a sub-agent's own agent-config value resolves to: one of the five sub-agent providers, else the
 *  install's provider (an unknown or unaccepted value, 'gromzo' included, falls back). Pure, so it is unit-tested. */
export function pickAgentProvider(perAgent: string | null, installProvider: ChannelProviderType): ChannelProviderType {
  if (perAgent === 'slack' || perAgent === 'telegram' || perAgent === 'discord' || perAgent === 'googlechat' || perAgent === 'teams') return perAgent
  return installProvider
}

/** The agent's own Telegram bot, whatever its engine: provider telegram and a bot token in its own channel dir.
 *  An engine edit judges the next engine with it. */
export function agentOwnTelegramBot(name: string): boolean {
  if (pickAgentProvider(readAgentChannelProvider(name), CHANNEL_PROVIDER) !== 'telegram') return false
  return !!readChannelToken('telegram', join(channelStateDir('telegram', agentDir(name)), '.env'))
}

/** A Codex agent whose channel is its own Telegram bot (token in its own channel dir): no Claude plugin slot. */
export function codexTelegramChannel(name: string): boolean {
  if (readAgentEngineConfigSafe(name).engine !== 'codex') return false
  return agentOwnTelegramBot(name)
}
