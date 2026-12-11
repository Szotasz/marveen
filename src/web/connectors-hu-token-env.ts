// Opt-in per-agent export of the connectors.hu token (vault id CONNECTORS_HU_TOKEN) into the
// agent's launch environment, so the `connectors` CLI works inside the agent. OFF by default:
// `"connectorsHuToken": true` in agents/<name>/agent-config.json.
//
// The value never reaches the command line: `makeRef` (launchSecretRef in the launcher) writes it
// to a 0600 file and returns a shell reference. This module only ever sees the value to hand it
// to `makeRef`, and never logs it.

export const CONNECTORS_HU_VAULT_ID = 'CONNECTORS_HU_TOKEN'

/**
 * The `export ... && ` prefix for the launch command; '' when the flag is off, the agent is the
 * main agent, or the vault secret is missing/empty (a warning is logged, the launch goes on).
 */
export function connectorsHuTokenLaunchEnv(
  enabled: boolean,
  isMainAgent: boolean,
  getSecretValue: (id: string) => string | null | undefined,
  makeRef: (value: string) => string,
  warn: (msg: string) => void,
): string {
  if (!enabled || isMainAgent) return ''
  const value = (getSecretValue(CONNECTORS_HU_VAULT_ID) ?? '').trim()
  if (!value) {
    warn(`connectorsHuToken is on but the vault secret ${CONNECTORS_HU_VAULT_ID} is missing or empty -- agent starts WITHOUT it`)
    return ''
  }
  return `export ${CONNECTORS_HU_VAULT_ID}=${makeRef(value)} && `
}
