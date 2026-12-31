// MEMSHARED1104: the setting_change proposal that turns the memoryIsolation field of NAMED agents on or off (key
// AGENT_MEMORY_ISOLATION), approved on the owner's Gromzo app. The field stands in each agent's agent-config.json, one
// file per agent, so an apply can stop halfway: the outcome and the main agent's message name who got it and who did not.
// It takes effect at the agent's next start (agent-process.ts); nothing is restarted here.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { HEARTBEAT_AGENT_ID, MAIN_AGENT_ID } from '../config.js'
import { createAgentMessage } from '../db.js'
import { logger } from '../logger.js'
import { agentDir, listAgentNames, listAllAgentNames, readAgentEngineConfigSafe, readAgentMemoryIsolation, readAgentRemoteHost, readAgentRunAsUser, writeAgentMemoryIsolation } from './agent-config.js'
import { memoryBoundaryState, provisionMemoryBoundaryDir, removeMemoryBoundaryDir } from './memory-boundary.js'
import { isRequesterName } from './permission-change-spec.js'

export const MEMORY_ISOLATION_KEY = 'AGENT_MEMORY_ISOLATION'
export type MemoryIsolationOp = 'on' | 'off'

/** agents: every agent the owner is shown, sorted, without a repeat; each has the opposite value at the filing. */
export interface MemoryIsolationSpec { key: typeof MEMORY_ISOLATION_KEY; op: MemoryIsolationOp; agents: string[]; requested_by: string }

const FIELDS = 'agents,key,op,requested_by'
const MAX_AGENTS = 50
const sorted = (names: Iterable<string>): string[] => [...new Set(names)].sort()
// Not canonicalJson: agent-create-spec.ts imports the routes, and agent-process.ts, which they import, imports this module.
const sameList = (a: string[], b: string[]): boolean => JSON.stringify(a) === JSON.stringify(b)

/** The first problem of a spec's content; null when it may be filed or applied. */
export function memoryIsolationProblem(s: Record<string, unknown>): string | null {
  if (Object.keys(s).sort().join(',') !== FIELDS) return `spec must have exactly ${FIELDS}`
  if (s.op !== 'on' && s.op !== 'off') return 'op must be on or off'
  if (!Array.isArray(s.agents) || s.agents.length === 0 || s.agents.length > MAX_AGENTS || !s.agents.every(isRequesterName)
    || !sameList(sorted(s.agents), s.agents)) return `agents must be a sorted list of 1 to ${MAX_AGENTS} agent names`
  if (!isRequesterName(s.requested_by)) return 'requested_by must be an agent name'
  return null
}

export type MemoryIsolationPlan = { ok: true; spec: MemoryIsolationSpec } | { ok: false; code: string; message: string }

/** What the request means now. One name that cannot be changed refuses the whole request: the owner approves a list. */
export function planMemoryIsolation(op: MemoryIsolationOp, wanted: string[], requestedBy: string): MemoryIsolationPlan {
  const no = (code: string, message: string): MemoryIsolationPlan => ({ ok: false, code, message })
  // The heartbeat agent is hidden from listAgentNames, but starts like the others; the other hidden folders do not start.
  const names = [...listAgentNames(), ...listAllAgentNames().filter((n) => n === HEARTBEAT_AGENT_ID)]
  const known = new Map(names.map((n) => [n.toLowerCase(), n]))
  const agents: string[] = []
  for (const name of wanted) {
    const agent = known.get(name.trim().toLowerCase())
    if (!agent) return no('unknown_agent', `There is no such agent: ${name.trim().slice(0, 64)}`)
    if (agent === MAIN_AGENT_ID) return no('agent_refused', `${agent} does not start the way this field takes effect.`)
    // The start reads the field only for a Claude agent on this machine (agent-process.ts startAgentProcess).
    if (readAgentEngineConfigSafe(agent).engine === 'codex') return no('agent_refused', `${agent} runs on Codex, which has no such memory.`)
    if (readAgentRemoteHost(agent)) return no('agent_refused', `${agent} runs on another machine, where this field has no effect.`)
    if (readAgentMemoryIsolation(agent) === (op === 'on')) return no('no_change', `memoryIsolation is ${op} already for ${agent}.`)
    agents.push(agent)
  }
  return { ok: true, spec: { key: MEMORY_ISOLATION_KEY, op, agents: sorted(agents), requested_by: requestedBy } }
}

/** The plan worked out again at the approval, only when it is still what the owner was shown. */
export function replanMemoryIsolation(s: MemoryIsolationSpec): { ok: true } | { ok: false; code: string } {
  const plan = planMemoryIsolation(s.op, s.agents, s.requested_by)
  if (!plan.ok) return { ok: false, code: plan.code === 'no_change' ? 'changed_since_filing' : plan.code }
  // op and requested_by were passed in from s, so only the list can differ
  return sameList(plan.spec.agents, s.agents) ? { ok: true } : { ok: false, code: 'changed_since_filing' }
}

/** The agents of a spec whose field is not what was asked. */
export const memoryIsolationMissing = (s: MemoryIsolationSpec): string[] => s.agents.filter((a) => readAgentMemoryIsolation(a) !== (s.op === 'on'))

/** Writes an approved change agent by agent; one failure does not stop the rest. ok: at least one was written. */
export function applyMemoryIsolation(s: MemoryIsolationSpec): { ok: boolean; error?: string; failed: string[] } {
  const failed: string[] = []
  let error: string | undefined
  for (const agent of s.agents) {
    try {
      writeAgentMemoryIsolation(agent, s.op === 'on')
    } catch (err) {
      failed.push(agent)
      error ??= `${agent}: ${err instanceof Error ? err.message : String(err)}`
    }
  }
  return { ok: failed.length < s.agents.length, error, failed }
}

/** Why the agent's own config file does not prove that the field is off; null when it does. Turning it off always leaves the
 *  file there, so a missing or broken one says nothing: the readers' default, false, must not end an isolation. */
function offNotProven(dir: string): string | null {
  const file = 'az agent-config.json'
  try {
    const config: unknown = JSON.parse(readFileSync(join(dir, 'agent-config.json'), 'utf-8'))
    return config !== null && typeof config === 'object' && !Array.isArray(config) ? null : `${file} tartalma nem JSON-objektum`
  } catch (err) {
    if (err instanceof SyntaxError) return `${file} hibás JSON`
    const code = (err as NodeJS.ErrnoException).code
    return code === 'ENOENT' ? `${file} hiányzik` : `${file} nem olvasható (${code ?? 'ismeretlen hiba'})`
  }
}

/** Whether a stub of ours stands in the agent dir. One that cannot be looked at counts as ours, so that it is told. */
function ourStubStands(dir: string): boolean {
  try { return ['stub', 'used'].includes(memoryBoundaryState(dir).state) } catch { return true }
}

const PER_USER = 'az ügynök külön felhasználóval fut, az ő mappájából a szerver nem töröl'
const told = new Set<string>()
/** Tells the main agent once per agent and reason; again after a dashboard restart. */
function tellOnce(name: string, why: string, text: string): void {
  if (told.has(`${name}\n${why}`)) return
  told.add(`${name}\n${why}`)
  logger.warn({ name, why }, 'memoryIsolation: the start differs from the field, or the field cannot be read; the main agent is told')
  try {
    createAgentMessage('system', MAIN_AGENT_ID, `[memoryIsolation] ${name} ${text}`)
  } catch (err) { logger.error({ err, name }, 'memoryIsolation: the message to the main agent failed') }
}

/** The start of an agent whose field does not read as on, before its session: takes our stub down when the field is off for
 *  certain. When a stub of ours stays, the agent stays isolated, and the main agent is told. */
export function endMemoryIsolation(name: string, dir: string): void {
  const unproven = offNotProven(dir)
  const keep = unproven ?? (readAgentRunAsUser(name) ? PER_USER : null)
  const why = keep === null ? removeMemoryBoundaryDir(dir) : ourStubStands(dir) ? keep : null
  if (why === null) return
  tellOnce(name, why, unproven !== null
    ? `IZOLÁLT MARADT, mert nem derül ki, hogy a beállítása ki van-e kapcsolva: ${why}. Ha a fájl rendbe jön, a következő induláskor a benne álló érték hat.`
    : `IZOLÁLT MARADT, pedig a beállítása ki van kapcsolva: a szerver a mappájában álló .git mappát nem szedte le. Ok: ${why}. A .git tartalmát meg kell nézni, mielőtt bárki leveszi: docs/config-reference.md, memoryIsolation.`)
}

/** The start of an agent whose field is on: makes the stub. Without one the agent still starts, on the shared notes, and
 *  the main agent is told. When a .git appeared there meanwhile, the agent is isolated by that one: the log is enough. */
export function startMemoryIsolation(name: string, dir: string): void {
  provisionMemoryBoundaryDir(dir, (why) => {
    try { if (memoryBoundaryState(dir).state !== 'none') return } catch { /* cannot be looked at: tell */ }
    tellOnce(name, why, `A KÖZÖS JEGYZETEKKEL INDUL, pedig a beállítása szerint saját jegyzetei vannak: a szerver nem tudta létrehozni a mappájában a .git mappát. Ok: ${why}. Az ügynök minden indulásakor újra megpróbálja.`)
  })
}

/**
 * For the scaffold that writes the heartbeat agent's whole agent-config.json at every dashboard start: whether the new
 * file has the field. A file that does not say whether it is off does not end an isolation: while a stub of ours stands,
 * the field goes back in, and the main agent is told.
 */
export function keepsMemoryIsolation(name: string, dir: string): boolean {
  if (readAgentMemoryIsolation(name)) return true
  const unproven = offNotProven(dir)
  if (unproven === null || !ourStubStands(dir)) return false
  tellOnce(name, unproven, `IZOLÁLT MARADT, és a memoryIsolation mezője BE LETT KAPCSOLVA: ${unproven}, a mappájában viszont a szerver izoláló .git mappája áll. Ha nem kell az izoláció, a kikapcsolást a gazda Gromzo-jóváhagyásával lehet kérni (AGENT_MEMORY_ISOLATION, off, ${name}).`)
  return true
}

/** The change log's two values, with the agents written only. */
export function memoryIsolationLog(s: MemoryIsolationSpec, failed: string[] = []): { from: string; to: string } {
  const names = s.agents.filter((a) => !failed.includes(a)).join(', ')
  return { from: `${s.op === 'on' ? 'off' : 'on'}: ${names}`, to: `${s.op}: ${names}` }
}

// ---------------------------------------------------------------------------
// The owner's texts
// ---------------------------------------------------------------------------

export function memoryIsolationTitle(lang: 'hu' | 'en'): string {
  return lang === 'hu' ? 'Ügynökök saját jegyzet-memóriája' : "Agents' own note memory"
}

export function renderMemoryIsolation(s: MemoryIsolationSpec, hash: string, hu: boolean): string {
  const on = s.op === 'on'
  const n = s.agents.length
  const names = s.agents.join(', ')
  return [
    ...(hu
      ? [
          on ? `Saját jegyzet-memória bekapcsolása ${n} ügynöknek: ${names}` : `Saját jegyzet-memória kikapcsolása ${n} ügynöknél: ${names}`,
          `Kérte: ${s.requested_by} (nem ellenőrzött: a kérő nevét semmi nem igazolja).`,
          ...(on
            ? [
                'Ha jóváhagyod: a felsorolt ügynökök a következő indulásuktól saját jegyzeteket vezetnek, és a közös jegyzeteket nem kapják meg maguktól. Addig minden marad. Más ügynököt nem érint.',
                'Mit nyersz: amit egyikük feljegyez, az nem kerül be magától a fő ügynök és a többiek munkájába.',
                'Mit kockáztatsz: egymás új tanulságait nem kapják meg maguktól, és ami csak a közös jegyzetekben áll, azt nem fogják tudni.',
                'A közös jegyzetek megmaradnak, semmi nem törlődik. A közös szabályszöveget továbbra is megkapják.',
                'Visszavonás: bármikor, egy ugyanilyen Gromzo-kéréssel. Az ügynök a következő indulásakor tér vissza a közös jegyzetekhez; ha ez valamelyiknél nem megy, a fő ügynök szól.',
              ]
            : [
                'Ha jóváhagyod: a felsorolt ügynökök a következő indulásuktól újra a közös jegyzeteket olvassák és írják, a fő ügynökkel együtt. Addig minden marad. Más ügynököt nem érint.',
                'Mit kockáztatsz: amit egyikük feljegyez, az újra bekerülhet a fő ügynök és a többiek munkájába.',
                'A saját jegyzeteik a helyükön maradnak, de nem töltődnek be. Ha valamelyik ügynök nem tud visszatérni a közös jegyzetekhez, a fő ügynök szól.',
                'Visszavonás: bármikor, egy ugyanilyen Gromzo-kéréssel.',
              ]),
        ]
      : [
          on ? `Turn on an own note memory for ${n} agent${n === 1 ? '' : 's'}: ${names}` : `Turn off the own note memory of ${n} agent${n === 1 ? '' : 's'}: ${names}`,
          `Requested by: ${s.requested_by} (not verified: nothing confirms the requester).`,
          ...(on
            ? [
                'If you approve: from their next start the agents listed keep their own notes and do not get the shared notes by themselves. Until then nothing changes. No other agent is affected.',
                "What you gain: what one of them writes down does not get into the main agent's and the others' work by itself.",
                "What you risk: they do not get each other's new lessons by themselves, and do not know what stands only in the shared notes.",
                'The shared notes stay, nothing is deleted. They still get the shared rules.',
                'To undo: any time, with another request like this in Gromzo. An agent goes back to the shared notes at its next start; if one cannot, the main agent tells you.',
              ]
            : [
                'If you approve: from their next start the agents listed read and write the shared notes again, together with the main agent. Until then nothing changes. No other agent is affected.',
                "What you risk: what one of them writes down can get into the main agent's and the others' work again.",
                'Their own notes stay where they are, but are not loaded. If an agent cannot go back to the shared notes, the main agent tells you.',
                'To undo: any time, with another request like this in Gromzo.',
              ]),
        ]),
    `${hu ? 'Beállítás' : 'Setting'}: ${s.key} (${s.op})`,
    `${hu ? 'Ellenőrző kód' : 'Check code'}: ${hash.slice(0, 8)}`,
  ].join('\n')
}

/** The message the main agent gets for an applied change: who got it, who did not, and whose .git the server will not remove. */
export function memoryIsolationAppliedMessage(approvalId: string, s: MemoryIsolationSpec, failed: string[]): string {
  const done = s.agents.filter((a) => !failed.includes(a))
  const stays = s.op === 'off' ? done.filter((a) => {
    const { state } = memoryBoundaryState(agentDir(a))
    return state === 'foreign' || state === 'used' || (state === 'stub' && readAgentRunAsUser(a) !== null)
  }) : []
  return [
    `[setting_change alkalmazva] id:${approvalId} kulcs:${s.key}`,
    `A gazda egy ellenőrzött Gromzo-eszközén jóváhagyta a memoryIsolation ${s.op === 'on' ? 'bekapcsolását' : 'kikapcsolását'}, és a szerver beírta: ${done.join(', ')}. Mindegyiknél a következő indulásakor hat, újraindítás nem történt.`,
    ...(failed.length > 0 ? [`NEM íródott be: ${failed.join(', ')}. Náluk a beállítás a régi; ha kell, új kérés kell rájuk.`] : []),
    ...(stays.length > 0 ? [`IZOLÁLT MARAD: ${stays.join(', ')}. A mappájukban olyan .git áll, amelyet a szerver nem szedhet le (nem ő hozta létre, azóta használták, vagy az ügynök külön felhasználóval fut). Kézi lépés kell: docs/config-reference.md, memoryIsolation.`] : []),
  ].join('\n')
}
