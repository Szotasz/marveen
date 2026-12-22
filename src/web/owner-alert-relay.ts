// NOTIFYGROMZOFOLLOW1218 (PR-B): the dashboard's owner-alert relay sink (notify.ts setOwnerRelaySink). It is the ONE
// place that writes a row from the two reserved relay ids (OWNER_ALERT_SENDER_ID, NOTIFY_SCRIPT_SENDER_ID; a source
// scan pins that), to the main agent, in-process. The messages route refuses both ids on every lane.
// A script line (notify-script) counts against the opt-in pair budget like a POSTed row between two agents would
// (Samu 46368 B3): over the budget nothing is written and false goes back, so the flush keeps the line in its file for
// the next sweep. The owner-alert message is one per sweep and stays exempt, as the 'system' writer was.
import { MAIN_AGENT_ID } from '../config.js'
import { countPairMessagesSinceHumanTurn, createAgentMessage } from '../db.js'
import { rankedSenders } from '../delivery-order.js'
import { logger } from '../logger.js'
import type { OwnerRelaySender } from '../notify.js'
import { decidePairBudget, pairBudgetLimit, pairBudgetWindowHours } from './message-priority.js'
import { NOTIFY_SCRIPT_SENDER_ID } from './sanitize.js'

export function ownerAlertRelaySink(from: OwnerRelaySender, content: string): boolean {
  if (from === NOTIFY_SCRIPT_SENDER_ID) {
    const budget = pairBudgetLimit()
    if (budget > 0) {
      const nowSec = Math.floor(Date.now() / 1000)
      const history = countPairMessagesSinceHumanTurn(from, MAIN_AGENT_ID, nowSec - pairBudgetWindowHours() * 3600, nowSec)
      const decision = decidePairBudget({
        budget, from, to: MAIN_AGENT_ID, urgent: false, rankedSenderIds: rankedSenders(), localAgentPair: true,
        previousCount: history.count, heldInEpisode: history.heldInEpisode,
      })
      if (decision.hold) {
        logger.warn({ from, to: MAIN_AGENT_ID, count: decision.count, budget }, 'gromzo: a script line is over the pair budget; it stays kept')
        return false
      }
    }
  }
  createAgentMessage(from, MAIN_AGENT_ID, content)
  return true
}
