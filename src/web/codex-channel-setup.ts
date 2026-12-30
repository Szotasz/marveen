// Rules of the channel setup route for a Codex agent (pure, so the route and the tests share them).

/** Why a Codex agent's channel setup is refused (null = go on); null for every non-Codex engine. */
export function codexChannelSetupRefusal(input: { engine: string, provider: string, extra: boolean, allowFrom: unknown }): string | null {
  if (input.engine !== 'codex') return null
  if (input.provider !== 'telegram' || input.extra) return 'Codex agents cannot own channel bindings'
  if (!Array.isArray(input.allowFrom) || input.allowFrom.length === 0) {
    return "a Codex agent's Telegram channel needs allowFrom (the user ids that may write to it)"
  }
  return null
}

/** A Codex agent has no Claude channel plugin, so the setup must not call setAgentEnabledPlugins. */
export function codexChannelSkipsPluginEnable(engine: string): boolean {
  return engine === 'codex'
}
