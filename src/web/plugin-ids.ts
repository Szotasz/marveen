// Single source of truth for channel plugin IDs.
// Add a new provider here and every consumer (agent-process, heartbeat,
// heartbeat-agent-scaffold, agents route) picks it up automatically.
export const CHANNEL_PLUGIN_IDS = {
  telegram: 'telegram@claude-plugins-official',
  slack: 'slack-channel@marveen-marketplace',
  discord: 'discord@claude-plugins-official',
  googlechat: 'googlechat@claude-channel-googlechat',
  teams: 'teams@marveen-marketplace',
} as const

export type ChannelPluginId = (typeof CHANNEL_PLUGIN_IDS)[keyof typeof CHANNEL_PLUGIN_IDS]

// The Gromzo channel plugin. It is no sub-agent's ChannelProviderType, so it is not in CHANNEL_PLUGIN_IDS: the
// launcher adds it itself (agent-config.json `gromzo: true`, agent-extra-channels.ts; the main agent's Gromzo,
// main-gromzo-launch.ts), and the gromzo-local marketplace entry is written under this key (gromzo-marketplace.ts).
export const GROMZO_CHANNEL_PLUGIN_ID = 'gromzo-channel@gromzo-local'

// Every channel plugin id whose on/off the launcher decides on its own: the channel scope and extraChannels
// (CHANNEL_PLUGIN_IDS) and the Gromzo setting. A per-agent field that enables plugins must refuse all of these
// (AGENTEXTRAPLUGINS1218), so a new channel plugin goes here, not into a copy.
export const LAUNCHER_CHANNEL_PLUGIN_IDS: readonly string[] = [...Object.values(CHANNEL_PLUGIN_IDS), GROMZO_CHANNEL_PLUGIN_ID]
