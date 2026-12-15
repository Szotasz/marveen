// Opt-in per-agent export of the connectors.hu token (vault id CONNECTORS_HU_TOKEN) into the
// agent's launch environment, so the `connectors` CLI works inside the agent. OFF by default:
// `"connectorsHuToken": true` in agents/<name>/agent-config.json.
//
// The value never reaches the command line: `makeRef` (launchSecretRef in the launcher) writes it
// to a 0600 file and returns a shell reference. This module only ever sees the value to hand it
// to `makeRef`, and never logs it.
//
// Who can read the token, and for how long:
//  - the file lives in store/.launch-secrets (dir 0700, file 0600), so only the dashboard's OS user;
//  - the launch shell expands it into the agent's environment, so the agent's own processes (and
//    any child it starts, e.g. the `connectors` CLI) see it, as does any process of the same OS user
//    that can read that session's environment;
//  - it stays until the agent session ends. clearLaunchSecrets() deletes the file on a normal stop
//    (the name `<agent>.CONNECTORS_HU_TOKEN` matches its `<agent>.` prefix); after a crash or an
//    external kill it stays until the next start overwrites it. After rotating the vault value,
//    restart the agent.
//
// Not covered: an agent that runs on a remote host or as another OS user (run-as). The reference is
// expanded by the launching shell, and nothing here makes the 0600 file readable there (or keeps
// it from being readable by the wrong user). A run-as agent is refused in code below (no export,
// a warning); a remote agent never reaches this launch path (startRemoteAgentProcess handles it
// earlier), so enable the flag only for local agents of the dashboard's own OS user.

export const CONNECTORS_HU_VAULT_ID = 'CONNECTORS_HU_TOKEN'

/**
 * The `export ... && ` prefix for the launch command; '' when the flag is off, the agent is the
 * main agent, the agent runs as another OS user (a warning is logged), or the vault secret is
 * missing/empty (a warning is logged, the launch goes on).
 */
export function connectorsHuTokenLaunchEnv(
  enabled: boolean,
  isMainAgent: boolean,
  getSecretValue: (id: string) => string | null | undefined,
  makeRef: (value: string) => string,
  warn: (msg: string) => void,
  runAs = false,
): string {
  if (!enabled || isMainAgent) return ''
  if (runAs) {
    // The 0600 secret file belongs to the dashboard's OS user: the run-as user could not read it, and
    // widening the file's mode is not this module's call. Refuse before the vault is even read.
    warn('connectorsHuToken is on but the agent runs as another OS user (run-as), which is not supported -- agent starts WITHOUT it')
    return ''
  }
  const value = (getSecretValue(CONNECTORS_HU_VAULT_ID) ?? '').trim()
  if (!value) {
    warn(`connectorsHuToken is on but the vault secret ${CONNECTORS_HU_VAULT_ID} is missing or empty -- agent starts WITHOUT it`)
    return ''
  }
  return `export ${CONNECTORS_HU_VAULT_ID}=${makeRef(value)} && `
}
