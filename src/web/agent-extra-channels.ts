/**
 * Per-agent co-listen channels (AGENTEXTRACH1006).
 *
 * The main agent can serve several providers from one session through
 * CHANNEL_PLUGINS_EXTRA (scripts/channels.sh). A sub-agent could not: its launch
 * read exactly one provider (resolveAgentProvider), and the channel-setup route
 * REWRITES channelProvider, so connecting Slack to a Telegram agent silently
 * replaced Telegram. This module is the sub-agent counterpart: an optional
 * agent-config field `extraChannels: ["slack"]` adds providers next to the
 * primary one, each with its own state dir, token and plugin.
 *
 * What the launch has to get right, and why each piece is here:
 *  - `--channels` must name EVERY plugin. A plugin that is loaded but not in the
 *    list delivers nothing ("server not in --channels list").
 *  - enabledPlugins must keep every one of them TRUE, in the agent's project
 *    settings AND in its isolated config dir. The scope step that stops a
 *    sub-agent fighting the main agent over a poller slot forces every
 *    non-primary channel plugin to false; the 2026-08-16 Discord co-listen
 *    outage was exactly that rewrite silencing the second bot on each restart
 *    (see readExtraChannelPluginIds in agent-process.ts).
 *  - each plugin finds its OWN state dir through its own <PROVIDER>_STATE_DIR
 *    export, so the extra provider's .env/access.json never touch the primary's.
 *
 * Fail-safe by construction: an extra provider without a token in its own
 * state dir contributes nothing, so a half-configured field cannot start a
 * plugin that would fall back to some other bot's token.
 */
import { accessSync, constants } from 'node:fs'
import { dirname, join } from 'node:path'
import { CHANNEL_PLUGIN_IDS } from './plugin-ids.js'
import { channelStateDir, channelStateDirEnvVar, readChannelToken, type ChannelProviderType } from '../channel-provider.js'

const KNOWN_PROVIDERS = Object.keys(CHANNEL_PLUGIN_IDS) as ChannelProviderType[]

/**
 * Normalise a raw `extraChannels` value: known provider ids only, trimmed,
 * de-duplicated, order kept, and never the primary provider (a provider listed
 * twice would put the same plugin on --channels twice).
 */
export function parseExtraChannels(raw: unknown, primary: string | null): ChannelProviderType[] {
  if (!Array.isArray(raw)) return []
  const out: ChannelProviderType[] = []
  for (const v of raw) {
    if (typeof v !== 'string') continue
    const p = v.trim() as ChannelProviderType
    if (!KNOWN_PROVIDERS.includes(p)) continue
    if (p === primary) continue
    if (!out.includes(p)) out.push(p)
  }
  return out
}

// GROMZOAGENTS1028: the Gromzo channel next to the primary one. It is NOT a
// ChannelProviderType: it has no bot token and no state dir. The plugin talks to
// the local marveen-mxd over agent.sock, and mxd holds every Matrix key; the
// agent only names itself (MXD_AGENT, the mxd [[agents]] slug = the fleet name).
// Opted in per agent with `gromzo: true` in agent-config.json (not inside
// extraChannels, which the channel-setup route rewrites through the provider
// list). Fail-safe like a tokenless extra: no usable agent.sock, or a name mxd
// would refuse, and the plugin is not loaded.
export const GROMZO_PLUGIN_ID = 'gromzo-channel@gromzo-local'
/** The plugin's own default (plugin/gromzo-channel, MXD_AGENT_SOCK unset). */
export const MXD_AGENT_SOCK_DEFAULT = process.platform === 'darwin'
  ? '/Library/Application Support/Marveen/mxd-run/agent.sock'
  : '/run/marveen-mxd/agent.sock'
/** mxd's slug rule (config.rs): lower-case letters, digits and '-', at most 32. */
const MXD_SLUG_RE = /^[a-z0-9-]{1,32}$/

export function wantsGromzo(raw: unknown): boolean {
  return raw === true
}

/**
 * MXDAGENTSOCKID1106: the agent's token file, `<agent.sock's dir>/tokens/<slug>.token`, which mxd writes at each
 * start (marveen-mxd agent_tokens). Every launcher of a Gromzo agent exports this, or a protected agent's hello is
 * refused (token_required).
 * MXDTOKENPATHEXPORT1214 (Samu 42282): ALWAYS for a good slug, also when the `tokens` dir is not there yet. An agent
 * that started before mxd's first start used to get no path and stayed tokenless until its next restart. The plugin
 * now tells an older mxd (one that never makes a tokens dir) apart on its real connection (marveen-mxd #130) and
 * falls back to a tokenless hello there; a new mxd's file is waited for. RELEASE ORDER: that plugin first; with an
 * older plugin and an older mxd, an exported path waits for a file that never comes.
 */
export function gromzoTokenFile(slug: string, sockPath: string = MXD_AGENT_SOCK_DEFAULT): string | null {
  if (!MXD_SLUG_RE.test(slug)) return null
  return join(dirname(sockPath), 'tokens', `${slug}.token`)
}

/** The launch-command export of the token path (absolute; no quote or $ can be in it), or ''. */
export function gromzoTokenExport(tokenFile: string | null): string {
  return tokenFile === null || /["$`\\]/.test(tokenFile) ? '' : `export MXD_AGENT_TOKEN_FILE="${tokenFile}" && `
}

/** Whether this user can talk to mxd's agent.sock (read and write). */
export function mxdAgentSockUsable(path: string = MXD_AGENT_SOCK_DEFAULT): boolean {
  try {
    accessSync(path, constants.R_OK | constants.W_OK)
    return true
  } catch {
    return false
  }
}

export type GromzoLaunchState = 'off' | 'on' | 'skipped-no-socket' | 'skipped-bad-name'

export interface ExtraChannelLaunch {
  /** The Gromzo channel's part in this launch (GROMZOAGENTS1028). */
  gromzo: GromzoLaunchState
  /** The MXD_SCOPE the Gromzo plugin got, when `gromzo` is 'on'. */
  gromzoScope?: 'both'
  /** Providers that actually take part in this launch (configured AND tokened). */
  providers: ChannelProviderType[]
  /** Providers configured but skipped because their state dir holds no token. */
  skipped: ChannelProviderType[]
  /** Marketplace plugin ids to keep enabled in every settings.json the launch reads. */
  pluginIds: string[]
  /** Appended to the --channels list: ` plugin:<id>` per provider, or ''. */
  channelArgs: string
  /** Shell exports for the extra plugins' state dirs, each ending in ' && ', or ''. */
  envExports: string
}

/**
 * Decide what the extra channels add to an agent launch. `primary` is the
 * agent's resolved provider; an extra equal to it is ignored. Token presence is
 * read through `hasToken` so the decision is testable without a filesystem.
 */
export function buildExtraChannelLaunch(
  extras: readonly ChannelProviderType[],
  primary: ChannelProviderType,
  agentDirPath: string,
  hasToken: (provider: ChannelProviderType, envPath: string) => boolean = (p, envPath) => !!readChannelToken(p, envPath),
  gromzoFor?: { slug: string; sockUsable: boolean; tokenFile?: string | null },
): ExtraChannelLaunch {
  const providers: ChannelProviderType[] = []
  const skipped: ChannelProviderType[] = []
  for (const p of extras) {
    // gromzo is never an extra channel's provider: the Gromzo plugin is added below on its own (GROMZONOPROVIDER1108).
    if (p === 'gromzo' || p === primary || providers.includes(p)) continue
    const dir = channelStateDir(p, agentDirPath)
    if (hasToken(p, join(dir, '.env'))) providers.push(p)
    else skipped.push(p)
  }
  const pluginIds: string[] = providers.map(p => CHANNEL_PLUGIN_IDS[p as Exclude<ChannelProviderType, 'gromzo'>])
  let envExports = providers.map(p => {
    const dir = channelStateDir(p, agentDirPath)
    const audit = p === 'slack' ? ` && export SLACK_AUDIT_LOG="${dir}/audit.jsonl"` : ''
    return `export ${channelStateDirEnvVar(p)}="${dir}"${audit} && `
  }).join('')
  // The slug goes into a shell export, so only mxd's own character set passes.
  let gromzo: GromzoLaunchState = 'off'
  let gromzoScope: 'both' | undefined
  if (gromzoFor) {
    if (!MXD_SLUG_RE.test(gromzoFor.slug)) gromzo = 'skipped-bad-name'
    else if (!gromzoFor.sockUsable) gromzo = 'skipped-no-socket'
    else {
      gromzo = 'on'
      pluginIds.push(GROMZO_PLUGIN_ID)
      // both = the owner DM AND the team (colleague DMs, team channels), for every gromzo agent:
      // no narrowing against the other channels (owner 2026-10-31, GROMZOSCOPEBOTH1031). A
      // senderRoleGate stays optional and per agent, wired by the scaffold as for Slack.
      gromzoScope = 'both'
      envExports += `export MXD_AGENT="${gromzoFor.slug}" && export MXD_SCOPE="${gromzoScope}" && ${gromzoTokenExport(gromzoFor.tokenFile ?? null)}`
    }
  }
  const channelArgs = pluginIds.map(id => ` plugin:${id}`).join('')
  return { gromzo, gromzoScope, providers, skipped, pluginIds, channelArgs, envExports }
}

/** Force the extra plugins on, after the primary-only scope step turned them off. */
export function enableExtraPlugins(
  enabledPlugins: Record<string, boolean>,
  pluginIds: readonly string[],
): Record<string, boolean> {
  const out = { ...enabledPlugins }
  for (const id of pluginIds) out[id] = true
  return out
}
