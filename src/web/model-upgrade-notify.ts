import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PROJECT_ROOT } from '../config.js'
import { logger } from '../logger.js'
import { notifyOwner } from '../notify.js'
import { getEffectiveSettingValue } from '../settings-store.js'
import { listAgentNames, resolveAgentModelDetailed } from './agent-config.js'
import { agentNewerModel } from './agent-newer-model.js'
import { measureClaudeCliVersionSync } from './claude-cli-version.js'
import { approvalTextLang } from './agent-text-lang.js'
import { atomicWriteFileSync } from './atomic-write.js'
import type { NewerModel } from './claude-models.js'
import { humanModelLabel } from './model-suggest.js'

// MODELUPGRADEHINT1216: once after a dashboard start, ONE owner message lists the sub-agents pinned to an older
// Claude model and the newer model of the same family (the same decision the agent card shows: agentNewerModel).
// Each (agent -> newer model) pair is reported once: store/model-upgrade-notified.json records it, and only after
// the message went out, so a failed delivery is retried at the next start. Nothing switches a model by itself.

export const MODEL_UPGRADE_NOTIFIED_PATH = join(PROJECT_ROOT, 'store', 'model-upgrade-notified.json')
const NOTICE_DELAY_MS = 120_000

export interface AgentModelRow { name: string; model: string; newer: NewerModel | null }
export interface UpgradeItem { name: string; from: string; to: NewerModel }
export type ModelUpgradeNoticeResult = 'disabled' | 'none' | 'sent' | 'failed'

/**
 * The agents with a newer model whose pair (agent -> that model) was not reported yet. A model the installed CLI
 * cannot start yet is left out (and so not recorded): the message comes once the CLI can start it.
 */
export function pendingModelUpgrades(agents: AgentModelRow[], notified: Record<string, string>): UpgradeItem[] {
  return agents
    .filter((a): a is AgentModelRow & { newer: NewerModel } => !!a.newer && !a.newer.cliTooOld && notified[a.name] !== a.newer.id)
    .map(a => ({ name: a.name, from: a.model, to: a.newer }))
}

export function modelUpgradeMessage(items: UpgradeItem[], lang: 'hu' | 'en'): string {
  const en = lang === 'en'
  const lines = items.map(i => `• ${i.name}: ${humanModelLabel(i.from.replace(/-\d{8}$/, ''))} → ${i.to.label}`)
  return [
    en ? 'ℹ️ A newer Claude model is available:' : 'ℹ️ Újabb Claude-modell érhető el:',
    ...lines,
    en
      ? 'You can switch in the agent settings (Model, Switch). Nothing changes until you save.'
      : 'Az ügynök beállításaiban válthatsz rá (Modell, Átváltás). Amíg nem mented, nem változik semmi.',
  ].join('\n')
}

function readNotified(path: string): Record<string, string> {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string') out[k] = v
    return out
  } catch {
    return {}
  }
}

function defaultAgents(): AgentModelRow[] {
  // Once, off any request: here the CLI may be measured synchronously, so a CLI-blocked model is never reported.
  return listAgentNames().map(name => ({ name, model: resolveAgentModelDetailed(name).model, newer: agentNewerModel(name, () => measureClaudeCliVersionSync().version) }))
}

function defaultEnabled(): boolean {
  try { return String(getEffectiveSettingValue('MODEL_UPGRADE_NOTIFY')) === '1' } catch { return true }
}

export async function runModelUpgradeNotice(deps: {
  agents?: () => AgentModelRow[]
  notify?: (text: string) => Promise<boolean>
  path?: string
  enabled?: boolean
  lang?: 'hu' | 'en'
} = {}): Promise<ModelUpgradeNoticeResult> {
  if (!(deps.enabled ?? defaultEnabled())) return 'disabled'
  const path = deps.path ?? MODEL_UPGRADE_NOTIFIED_PATH
  let items: UpgradeItem[]
  const notified = readNotified(path)
  try {
    items = pendingModelUpgrades((deps.agents ?? defaultAgents)(), notified)
  } catch (err) {
    logger.warn({ err }, 'model-upgrade notice: could not read the agents')
    return 'none'
  }
  if (items.length === 0) return 'none'
  let sent = false
  try {
    sent = await (deps.notify ?? notifyOwner)(modelUpgradeMessage(items, deps.lang ?? approvalTextLang()))
  } catch (err) {
    logger.warn({ err }, 'model-upgrade notice: delivery failed')
  }
  if (!sent) return 'failed'
  for (const i of items) notified[i.name] = i.to.id
  try {
    mkdirSync(dirname(path), { recursive: true })
    atomicWriteFileSync(path, JSON.stringify(notified, null, 2) + '\n')
  } catch (err) {
    // The message went out; without the record the next start sends it once more. Never fails the start.
    logger.warn({ err, path }, 'model-upgrade notice: could not record the reported pairs')
  }
  logger.info({ agents: items.map(i => i.name) }, 'model-upgrade notice sent')
  return 'sent'
}

/** Once, two minutes after the dashboard start (the channels and the bot are up by then); never keeps the process alive. */
export function scheduleModelUpgradeNotice(): void {
  const timer = setTimeout(() => {
    runModelUpgradeNotice().catch(err => logger.warn({ err }, 'model-upgrade notice failed'))
  }, NOTICE_DELAY_MS)
  timer.unref?.()
}
