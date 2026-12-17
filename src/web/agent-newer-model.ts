import { join } from 'node:path'
import { MAIN_AGENT_ID } from '../config.js'
import { claudeSupportForCli } from '../claude-cli-support.js'
import { agentDir, readAgentCustomProvider, readAgentEngineConfigSafe, readFileOr, resolveAgentModelDetailed } from './agent-config.js'
import { cachedClaudeCliVersion } from './claude-cli-version.js'
import { newerClaudeModel, pinsOwnModel, type NewerModel } from './claude-models.js'

/**
 * MODELUPGRADEHINT1216: the newer Claude model a sub-agent could switch to, or null. Shared by the agent API
 * (card badge, settings row) and the owner message after a dashboard start, so both say the same thing.
 *
 * Only a model the agent pins itself (its own `model`, not `inherit`) gets a hint: no model, a model profile
 * and `inherit` all follow what the install decides. The main agent, a Codex agent and an agent on a custom
 * provider (whose models are that provider's, not the picker's) never get one. The CLI version is read only when
 * there is a newer model to gate. By default it is the cached measurement, never a probe: the agent list calls this
 * for every agent on every refresh, and an unmeasured CLI fails open. The start-up notice passes a probing reader.
 */
export function agentNewerModel(name: string, cliVersion: () => string | null = cachedClaudeCliVersion): NewerModel | null {
  if (name === MAIN_AGENT_ID) return null
  let raw: { model?: unknown } = {}
  try { raw = JSON.parse(readFileOr(join(agentDir(name), 'agent-config.json'), '{}')) } catch { return null }
  if (!raw || !pinsOwnModel(raw.model)) return null
  if (readAgentCustomProvider(name)) return null
  // A Codex agent keeps a Claude `model` in its config, but has no Claude model picker and never runs it.
  if (readAgentEngineConfigSafe(name).engine === 'codex') return null
  const model = resolveAgentModelDetailed(name).model
  if (!newerClaudeModel(model, null)) return null
  return newerClaudeModel(model, claudeSupportForCli(cliVersion()))
}
