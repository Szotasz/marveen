import { logger } from '../logger.js'
import { notifyOwner } from '../notify.js'
import { getEffectiveSettingValue } from '../settings-store.js'
import { clearAgentLatestSwitch, readAgentDisplayName, readAgentLatestRecord, settleAgentLatestModel } from './agent-config.js'
import { agentPlanKey } from './agent-plan-key.js'
import { approvalTextLang } from './agent-text-lang.js'
import { humanModelLabel } from './claude-models.js'
import { measureClaudeCliVersionSync } from './claude-cli-version.js'
import { readModelFallbackConfig } from './model-fallback-store.js'
import { weeklyMeasuredSpent } from './weekly-spent.js'

// MODELLATEST1223: the two launch steps of an agent set to "always the newest Sonnet / Opus" (latest-model.ts).

/**
 * Before the start reads the model. A failed write costs only the switch: the agent starts on the recorded model.
 * cliVersion: the CLI that will run the agent; a remote agent's is the one on its host (LATESTMODELREMOTE1223).
 */
export function settleLatestModelForStart(
  name: string,
  cliVersion: () => string | null = () => measureClaudeCliVersionSync().version,
): void {
  try {
    const now = Date.now()
    settleAgentLatestModel(name, {
      cliVersion,
      now,
      revertAfterMs: readModelFallbackConfig().revertAfterMinutes * 60_000,
      plan: () => agentPlanKey(name),
      spent: (plan) => weeklyMeasuredSpent(plan, now),
    })
  } catch (err) {
    logger.warn({ err, name }, 'latest model: could not settle the model for this start')
  }
}

export function latestModelSwitchMessage(agent: string, from: string, to: string, lang: 'hu' | 'en'): string {
  const change = `${humanModelLabel(from)} → ${humanModelLabel(to)}`
  return lang === 'en'
    ? `ℹ️ ${agent} started on another model: ${change}\nIts model is set to "always the newest". To keep one model, pick it in the agent settings (Model).`
    : `ℹ️ ${agent} másik modellel indult: ${change}\nA modellje „mindig a legújabb” értéken áll. Ha egy modellnél maradnál, az ügynök beállításaiban választhatod ki (Modell).`
}

function defaultEnabled(): boolean {
  try { return String(getEffectiveSettingValue('MODEL_UPGRADE_NOTIFY')) === '1' } catch { return true }
}

/** Once the session is up. The switch stays recorded until the message went out, so a failed one is sent at the next start. */
export async function notifyLatestModelSwitch(name: string, deps: {
  notify?: (text: string) => Promise<boolean>
  enabled?: boolean
  lang?: 'hu' | 'en'
} = {}): Promise<'none' | 'disabled' | 'sent' | 'failed'> {
  try {
    const rec = readAgentLatestRecord(name)
    if (!rec?.switchedFrom) return 'none'
    const enabled = deps.enabled ?? defaultEnabled()
    if (enabled) {
      const text = latestModelSwitchMessage(readAgentDisplayName(name), rec.switchedFrom, rec.model, deps.lang ?? approvalTextLang())
      if (!(await (deps.notify ?? notifyOwner)(text))) return 'failed'
    }
    clearAgentLatestSwitch(name, rec.model)
    logger.info({ name, from: rec.switchedFrom, to: rec.model, told: enabled }, 'latest model: the agent switched model')
    return enabled ? 'sent' : 'disabled'
  } catch (err) {
    logger.warn({ err, name }, 'latest model: could not tell the owner about the switch')
    return 'failed'
  }
}
