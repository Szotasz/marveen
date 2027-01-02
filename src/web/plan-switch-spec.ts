// PLANSWITCHAPPR1229: the stored spec behind a plan_switch approval: which sub-agents move from which Claude plan to
// which. This file holds what the Gromzo post and the filing both need (the owner's text, the verified read of the stored
// spec); the filing, the consumer and the sweep are in plan-switch-approval.ts.
import { createHash } from 'node:crypto'
import { getDb, type Approval } from '../db.js'
import { quoted } from './text-change-lines.js'

export const PLAN_SWITCH_CATEGORY = 'plan_switch'

/** from: the agent's plan id at the filing, null for none. from_label is null when that id is not registered. The labels
 *  are the registry's own, never the requester's. to_login: a sha256 of the login the new plan stands for
 *  (planLoginFingerprint in plan-switch-approval.ts); only compared, never shown. */
export interface PlanSwitch { agent: string; from: string | null; from_label: string | null; to: string; to_label: string; to_login: string }
export interface PlanSwitchSpec { switches: PlanSwitch[]; reason: string; requested_by: string }

export const planSwitchHash = (json: string): string => createHash('sha256').update(json, 'utf8').digest('hex')

/** The owner's text. Only the reason is the requester's, and the text says so. */
export function renderPlanSwitch(spec: PlanSwitchSpec, hash: string, lang: 'hu' | 'en'): string {
  const hu = lang === 'hu'
  const plan = (id: string | null, label: string | null): string => {
    if (id === null) return hu ? '(nincs saját csomagja)' : '(no plan of its own)'
    return label === null ? `${quoted(id, lang)} ${hu ? '(már nincs regisztrálva)' : '(no longer registered)'}` : `${quoted(label, lang)} (${id})`
  }
  const n = spec.switches.length
  return [
    hu ? `Claude-csomag váltása: ${n} ügynök` : `Claude plan switch: ${n} ${n === 1 ? 'agent' : 'agents'}`,
    ...spec.switches.map((s) => `- ${s.agent}: ${plan(s.from, s.from_label)} -> ${plan(s.to, s.to_label)}`),
    hu
      ? 'Ha jóváhagyod: a szerver pontosan ezeket az ügynököket állítja át, és mindegyiket ÚJRAINDÍTJA. Amelyik éppen dolgozik, azt egy ideig megvárja, utána akkor is újraindítja. A szándékosan leállított ügynök nem indul el, a következő indulásakor lép az új csomagra.'
      : 'If you approve: the server switches exactly these agents and RESTARTS each of them. It waits a while for one that is working, then restarts it anyway. An agent stopped on purpose is not started; it uses the new plan from its next start.',
    hu
      ? 'Ha a jóváhagyásig bármelyik ügynök csomagja megváltozik, vagy az új csomag más nevet, más config-mappát vagy más tárolt tokent kap, a szerver egyiket sem állítja át. Azt NEM ellenőrzi, melyik fiók van bejelentkezve: ha ugyanabba a config-mappába közben másik fiókkal léptek be, azt nem veszi észre.'
      : 'If, before your approval, the plan of any of them changes, or the new plan gets another name, another config directory or another stored token, the server switches none. It does NOT check which account is signed in: another account signed in inside the same config directory is not noticed.',
    hu
      ? `Kérte: ${spec.requested_by} (nem ellenőrzött: a kérő nevét semmi nem igazolja).`
      : `Requested by: ${spec.requested_by} (not verified: nothing confirms the requester).`,
    `${hu ? 'Az ügynök indoklása (nem ellenőrzött)' : "The agent's reason (not checked)"}: "${quoted(spec.reason, lang).replace(/"/g, '\\"')}"`,
    `${hu ? 'Ellenőrző kód' : 'Check code'}: ${hash.slice(0, 8)}`,
  ].join('\n')
}

/** The stored spec of a plan_switch approval, only while it still hashes to the approval's content hash. */
export function verifiedPlanSwitch(approval: Approval): PlanSwitchSpec | null {
  if (approval.category !== PLAN_SWITCH_CATEGORY || !approval.content_hash) return null
  const row = getDb().prepare('SELECT spec_json FROM plan_switch_specs WHERE approval_id = ?').get(approval.id) as { spec_json: string } | undefined
  if (!row || planSwitchHash(row.spec_json) !== approval.content_hash) return null
  try { return JSON.parse(row.spec_json) as PlanSwitchSpec } catch { return null }
}
