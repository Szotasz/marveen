// GROMZOPERMCHG1217 (slice 3): the plain card, an agent's request in its own words on the owner's Gromzo app, for a
// category without a card or a path of its own (db.ts isPlainCardCategory). Nothing in it is verified, so the server
// says so above the text, and the approval is bound to that text (db.ts plainCardHash), never to what the agent does
// next. The whole text goes out or no card does: every reason for none is told to the requester.
import { getDb, isPlainCardCategory, plainCardHash, type Approval } from '../db.js'
import { categoryStanding } from './autonomy-level.js'
import { decisionDeadline, type ApprovalLang } from './approval-texts.js'
import { DECISION_EXPIRES_IN_MIN_S } from './mxd-dash.js'
import { cardAgentChars, cardAgentLoss, isRequesterName, markedAgentText, mimicsGateBlock } from './permission-change-spec.js'

/** mxd's kind and gate of every plain card: fixed, so no category an agent names becomes one. */
export const PLAIN_REQUEST_KIND = 'plain_request'
/** The plain cards on the owner's app at once, per requester and in all (permission_change's numbers). */
export const PLAIN_CARD_MAX_PER_REQUESTER = 3
export const PLAIN_CARD_MAX = 20
/** A request with less time left gets no card: under mxd's minimum the post would close the request as expired, and the
 *  post itself takes a few seconds. */
export const PLAIN_CARD_MIN_LEFT_S = DECISION_EXPIRES_IN_MIN_S + 30

const T = {
  hu: {
    title: 'Egy ügynök kérése',
    requester: (a: string) => `Kérte: ${a} (nem ellenőrzött: a kérő nevét semmi nem igazolja).`,
    category: (c: string) => `Kategória: ${c}`,
    unknown: 'FIGYELEM: ez a kategória nem szerepel a gép szabályai között.',
    forAgent: (a: string) => `Az engedélyt ez az ügynök használhatja fel: ${a}`,
    text: 'Az ügynök szövege. A szerver nem ellenőrizte, és azt sem tudja ellenőrizni, hogy az ügynök utána pontosan ezt teszi:',
    replaced: (n: number) => `(${n} jel helyén ? áll, mert a kártya nem tudja megmutatni, például hangulatjel, idézőjel vagy euró-jel)`,
    approve: 'Ha jóváhagyod: az engedély ehhez a szöveghez tartozik, nem ahhoz, amit az ügynök utána tesz.',
    code: 'Ellenőrző kód',
  },
  en: {
    title: "An agent's request",
    requester: (a: string) => `Requested by: ${a} (not verified: nothing confirms the requester).`,
    category: (c: string) => `Category: ${c}`,
    unknown: "WARNING: this category is not among this machine's rules.",
    forAgent: (a: string) => `The agent that may use the approval: ${a}`,
    text: "The agent's text. The server has not verified it, and cannot check that the agent then does exactly this:",
    replaced: (n: number) => `(${n} characters are shown as ?, because the card cannot show them, for example an emoji, a curly quote or a euro sign)`,
    approve: 'If you approve: the approval covers this text, not what the agent does afterwards.',
    code: 'Check code',
  },
} as const

export function plainCardTitle(lang: ApprovalLang): string { return T[lang].title }

const flat = (s: string): string => s.normalize('NFKC').toLowerCase().normalize('NFD').replace(/[^a-z0-9]/g, '')
// the server's own lines, cut to a part no request needs: an agent's text that holds one could read as the server's
const SERVER_WORDS = Object.values(T).flatMap((t) => [t.unknown, t.text, t.approve].map((s) => flat(s).slice(0, 24)).concat(flat(t.code)))

export type PlainCardRefusal = 'not_plain' | 'payload' | 'level_1' | 'rules_unreadable' | 'hidden_characters' | 'mimics_card' | 'expires_soon'

/** The card's body, or why the request has none. [closesAt]: when mxd closes the row, if before the request's own end. */
export function plainCard(a: Approval, lang: ApprovalLang, closesAt?: number, nowS: number = Math.floor(Date.now() / 1000)): { text: string } | { refusal: PlainCardRefusal } {
  if (!isPlainCardCategory(a.category) || !isRequesterName(a.agent_id) || (a.for_agent != null && !isRequesterName(a.for_agent))) return { refusal: 'not_plain' }
  if (a.action_payload) return { refusal: 'payload' }
  const standing = categoryStanding(a.category)
  if (standing === 'level_1') return { refusal: 'level_1' }
  if (standing === 'unreadable') return { refusal: 'rules_unreadable' }
  const { hidden, replaced } = cardAgentLoss(a.action_description)
  if (hidden) return { refusal: 'hidden_characters' }
  const hash = plainCardHash(a)
  const words = flat(a.action_description)
  if (mimicsGateBlock(a.action_description, hash) || SERVER_WORDS.some((w) => words.includes(w))) return { refusal: 'mimics_card' }
  if (a.timeout_at != null && a.timeout_at - nowS < PLAIN_CARD_MIN_LEFT_S) return { refusal: 'expires_soon' }
  const t = T[lang]
  const deadline = decisionDeadline(a.timeout_at != null && closesAt != null ? Math.min(a.timeout_at, closesAt) : a.timeout_at, lang)
  return {
    text: [
      t.requester(a.agent_id),
      t.category(a.category),
      ...(standing === 'unknown' ? [t.unknown] : []),
      ...(a.for_agent != null ? [t.forAgent(a.for_agent)] : []),
      '',
      t.text,
      markedAgentText(cardAgentChars(a.action_description)),
      ...(replaced > 0 ? [t.replaced(replaced)] : []),
      '',
      t.approve,
      `${t.code}: ${hash.slice(0, 8)}`,
      ...(deadline ? ['', deadline] : []),
    ].join('\n'),
  }
}

// The posts still under way: their row in approval_gromzo_posts is written only when mxd took the card.
const posting = new Map<string, string>()
/** Counts the request's card from now until its post has an outcome (a card that went out has its row by then). */
export function trackPlainPost<P>(approval: Approval, post: Promise<P>): Promise<P> {
  posting.set(approval.id, approval.agent_id)
  return post.finally(() => { posting.delete(approval.id) })
}

/** The plain cards the owner still has on the app. Read from the posted rows, not the requests' status: a request timed
 *  out by its own requester keeps its card until the card's time is up, so closing requests frees no place. */
export function openPlainCards(requester: string, nowS: number = Math.floor(Date.now() / 1000)): { own: number; all: number } {
  const rows = getDb().prepare(`
    SELECT a.id AS id, a.agent_id AS agent_id, a.category AS category FROM approval_gromzo_posts g JOIN approvals a ON a.id = g.approval_id
    WHERE g.state IN ('pending', 'consuming') AND (a.timeout_at IS NULL OR a.timeout_at > ?)
  `).all(nowS) as Array<{ id: string; agent_id: string; category: string }>
  const cards = new Map(posting)
  for (const r of rows) if (isPlainCardCategory(r.category)) cards.set(r.id, r.agent_id)
  return { own: [...cards.values()].filter((agent) => agent === requester).length, all: cards.size }
}

const WHY: Record<PlainCardRefusal | 'too_long', string> = {
  not_plain: 'ennek a kategóriának nincs Gromzo-kártyája. Ne várj Gromzo-döntésre; ha sürgős, szólj a fő ügynöknek.',
  payload: 'a kéréshez payload is tartozik, és azt a kártya nem mutatja meg. Írd bele a szövegbe, amiről a gazdának tudnia kell, és add be újra payload nélkül, vagy a fő ügynök kérdezze meg a gazdát.',
  level_1: 'ez a kategória 1-es szintű (csak jelez), vagyis jóváhagyással sem végezhető el. Ne csináld meg, jelezd a fő ügynöknek.',
  rules_unreadable: 'a gép szint-beállítása (autonomy-config.json) hiányzik, üres vagy nem olvasható, ezért nem tudni, jóváhagyható-e. Szólj a fő ügynöknek.',
  hidden_characters: 'a szövegében rejtett, irányváltó vagy vezérlő karakter van (a tabulátor is az). Vedd ki, és add be újra.',
  mimics_card: 'a szövege a kártya vagy egy kapu saját szavait ismétli, vagy idegen ábécé betűje van benne. Írd át, és add be újra.',
  expires_soon: `${PLAIN_CARD_MIN_LEFT_S} másodpercnél hamarabb lejár. Add be újra hosszabb határidővel.`,
  too_long: 'a teljes szövege nem fér a kártyára, és levágva nem megy ki. Rövidítsd, és add be újra.',
}
const NOT_ON_GROMZO = 'A kérés beérkezett, de a gazda Gromzo-appjában NEM jelenik meg: '

/** What the requester reads when its request gets no card (Hungarian: the agents read it). */
export function plainCardNote(why: PlainCardRefusal | 'too_long'): string { return NOT_ON_GROMZO + WHY[why] }

/** The same when the cap is full; null while there is a place. */
export function plainCapNote(open: { own: number; all: number }): string | null {
  const mine = open.own >= PLAIN_CARD_MAX_PER_REQUESTER
  if (!mine && open.all < PLAIN_CARD_MAX) return null
  const full = mine ? `már ${open.own} kérésed kártyája vár ott (a korlát kérőnként ${PLAIN_CARD_MAX_PER_REQUESTER})` : `már ${open.all} ilyen kártya vár ott (a korlát összesen ${PLAIN_CARD_MAX})`
  return `${NOT_ON_GROMZO}${full}. A kártya később sem megy ki magától: várd meg, amíg a gazda dönt róluk vagy lejárnak, és add be újra, vagy a fő ügynök kérdezze meg a gazdát.`
}
