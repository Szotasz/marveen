// Which Claude sign-in the main agent starts with the next time, for the Gromzo list (routes/gromzo.ts): the common one
// of this install (the fleet token), or one of its own. The Gromzo wizard offers a sign-in only for the common one,
// because the dashboard's sign-in changes only that.
//
// The list is polled, so this only reads: no folder is provisioned, nothing is written or started, and the vault is not
// asked (on macOS that can open a Keychain window). The rules are the launch's own (agent-process.ts, main-auth.ts). What
// they cannot tell without the vault, and every file the launch would read as empty because it is damaged, is "unknown".
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MAIN_AGENT_ID, PROJECT_ROOT } from '../config.js'
import { getOverridesFileState } from '../settings-store.js'
import { agentDir } from './agent-config.js'
import {
  FLEET_OAUTH_TOKEN_PATH, explicitConfigDirLacksOwnLogin, mainAgentSharedConfigDir, resolveMainAgentConfigDir,
  resolveMainAgentRotatedConfigDir, resolveMainAgentRotatedTokenSecretId,
} from './agent-process.js'
import { CLAUDE_PLANS_PATH } from './claude-plans.js'
import { CLAUDE_PLANS_STATE_PATH } from './claude-plans-state.js'
import { cfgKindFromDecision, decideMainAuth, gatherMainAuthInputs, readMainAuthLaunched, type MainAuthInputs } from './main-auth.js'

export type MainLogin = 'shared' | 'own' | 'unknown'

/** Pure: the common sign-in, or the main agent's own (its own config dir, its own plan, an API key, another provider). */
export function mainLoginOf(i: MainAuthInputs): 'shared' | 'own' {
  if (i.customProvider || i.cfgKind === 'own-login' || i.cfgKind === 'plan-token') return 'own'
  const { effective } = decideMainAuth(i)
  return effective === 'api' || effective === 'keyonly' ? 'own' : 'shared'
}

/** The file is there but cannot be read, or (json) does not parse. A missing file is a normal state. */
function damaged(path: string, json: boolean): boolean {
  let text: string
  try { text = readFileSync(path, 'utf-8') } catch (err) { return (err as NodeJS.ErrnoException)?.code !== 'ENOENT' }
  if (!json) return false
  try { JSON.parse(text); return false } catch { return true }
}

/** The live answer. Never throws. */
export function mainLoginNow(): MainLogin {
  try {
    if (getOverridesFileState().state === 'unreadable') return 'unknown'
    if (damaged(join(PROJECT_ROOT, '.env'), false) || damaged(FLEET_OAUTH_TOKEN_PATH, false)) return 'unknown'
    if ([join(agentDir(MAIN_AGENT_ID), 'agent-config.json'), CLAUDE_PLANS_PATH, CLAUDE_PLANS_STATE_PATH].some((p) => damaged(p, true))) return 'unknown'
    const explicit = resolveMainAgentConfigDir(true)
    // The two launch paths differ here: channels.sh gives such a dir the fleet token, the dashboard's respawn does not.
    if (explicit !== null && explicitConfigDirLacksOwnLogin(explicit)) return 'unknown'
    const ownDir = explicit ?? resolveMainAgentRotatedConfigDir()
    const tokenSecretId = ownDir === null ? resolveMainAgentRotatedTokenSecretId() : null
    // The plain isolated dir is not told apart from the shared root: both start with the common sign-in.
    const dir = ownDir ?? (tokenSecretId !== null ? mainAgentSharedConfigDir() : null)
    const kind = cfgKindFromDecision({ isolatedConfigDir: dir, ownCredentials: ownDir !== null, tokenSecretId })
    const inputs = gatherMainAuthInputs(kind, dir, { vaultKey: '' })
    const login = mainLoginOf(inputs)
    if (login === mainLoginOf({ ...inputs, vaultKey: 'present' })) return login
    // API key mode with no key in .env: only the vault knows. The last launch says whether it ran on a key.
    return readMainAuthLaunched()?.effective === 'api' ? 'own' : 'unknown'
  } catch {
    return 'unknown'
  }
}
