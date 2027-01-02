// SCHEDGROMZO1224: the owner's Gromzo DM as the place of the main agent's scheduled results
// (SCHEDULED_DELIVERY_CHANNEL = "gromzo:owner"). The task files stay as they are: a few known delivery lines in them
// send the result to the owner's old Slack DM, and while the setting is the Gromzo DM the runner puts a fixed Gromzo
// line in their place when it builds the prompt. Which tasks get it is scheduledTaskPrompt (schedule-runner.ts).
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { PROJECT_ROOT } from '../config.js'

/** The one Gromzo value SCHEDULED_DELIVERY_CHANNEL takes, and its chat half. "owner" is the reply tool's own target
 *  word (to: "owner"), not a chat id: the setting names no other Gromzo room. */
export const GROMZO_OWNER_DELIVERY = 'gromzo:owner'
export const GROMZO_OWNER_CHAT = 'owner'

/** How a prompt names the Gromzo reply: a scheduled result is a new subject, so it goes to the main chat. */
export const GROMZO_OWNER_REPLY = 'to: "owner", placement: "main"'

const NOTIFY_SH = join(PROJECT_ROOT, 'scripts', 'notify.sh')

// Fixed text: nothing of a setting or a task goes into it, only the path of notify.sh. One try of notify.sh: a message
// it hands to the Gromzo route comes back to the main agent, so a second one could go round for ever.
const GROMZO_LINE =
  '**KÉZBESÍTÉS (a gazda beállítása): a gazdának szóló minden üzenet a GROMZÓRA megy, a gazda Gromzo-DM-jébe. ' +
  `Eszköz: a Gromzo \`reply\` tool, ${GROMZO_OWNER_REPLY}, reply_to nélkül. ` +
  'Ahol a lenti szöveg a gazdának Slackre, a Slack DM-jébe küldene, ott is ez a cél; ahol névvel megnevezett más csatornát ad meg, ott az érvényes. ' +
  `Ha a Gromzo reply tool hiányzik vagy hibát ad: \`${NOTIFY_SH} "<szöveg>"\`, EGYSZER. ` +
  'Akkor ment ki, ha a kimenetben `(Slack)` vagy `Ertesites atadva (Gromzo` áll. ' +
  'TELEGRAMRA SOHA, akkor sem, ha a lenti szöveg Telegramot említ: ott a "Telegram" a gazdának szóló kimenetet jelenti, a címzett a Gromzo-DM. ' +
  'Ha a notify.sh sem vitte ki, a hibát és a szöveget a napi naplóba és a kártyára írd, újra és más csatornán ne próbáld.**'

/** The known lines by the SHA-256 of the whole line, and what stands in their place. Only the hash is here: the lines
 *  hold the owner's Slack id and a path of their machine, and this repository is public. */
export const LEGACY_DELIVERY_LINES: ReadonlyMap<string, string> = new Map([
  // the common header of 2026-10-10
  ['a5b7391c7daa6172f7538490ce25eae3011d9686d0fbdf24cf2e980725f07629', GROMZO_LINE],
  // the line of gromzo-inbox-monitor
  ['1be5ec030dafa0d1fa7afa5ca4b0e45aafb49a17c1de7072f9e29ea791c5b24a', GROMZO_LINE],
  // the line of marveenio-inbox-monitor, with its own second sentence
  ['776baf9fcfc5c24917781b61924f1e97729434678d605a6879b0f6dff67ba0dc', `${GROMZO_LINE} Ha nincs új levél: csend, csak a state frissül.`],
])

const isDeliveryLine = (line: string): boolean => /^\**KÉZBESÍTÉS/.test(line)

/**
 * The task text with its delivery line replaced: only when it has exactly ONE delivery line and that line is a known
 * one, byte for byte. Otherwise the text is unchanged; `unknown` says that it does have a delivery line.
 */
export function swapLegacyDeliveryLine(prompt: string, table: ReadonlyMap<string, string> = LEGACY_DELIVERY_LINES): { prompt: string; swapped: boolean; unknown: boolean } {
  const lines = prompt.split('\n')
  const at = lines.flatMap((line, i) => (isDeliveryLine(line) ? [i] : []))
  if (at.length === 0) return { prompt, swapped: false, unknown: false }
  const text = at.length === 1 ? table.get(createHash('sha256').update(lines[at[0]!]!, 'utf8').digest('hex')) : undefined
  if (text === undefined) return { prompt, swapped: false, unknown: true }
  lines[at[0]!] = text
  return { prompt: lines.join('\n'), swapped: true, unknown: false }
}
