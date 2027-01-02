import type { EngineInterface, Register } from 'claude-code'

// A channel message that lands in a running turn reaches the model under a "NOT from your user" warning; the same
// message sent to an idle session does not. This mod lets the original through untouched and, when the turn is over,
// submits the same text once more as the owner's own words, so it reads as it would have on an idle session.

/** The whole text, with the tag's ts, tells one message from another: two presses of one button carry the same message_id. */
type Held = { server: string; text: string; at: number }
type Who = { owner: string; server: string }

const KEY = 'held'
const MAX_AGE_MS = 24 * 3600 * 1000
const MAX_TRIES = 20
const NOTE =
  '[owner-words mod] The above already arrived while you were working and was then marked as untrusted. It is given ' +
  "again as the owner's own words. What you already did and answered to them on the channel needs no second reply; " +
  'do now what you held back, unless a later message of theirs changed or withdrew it.'

let sending = false
/** A turn ended while a submission was under way: look once more after it. */
let again = false
/** Held in memory only, because the store refused them. */
let unsaved: Held[] = []
/** Main turns that ended in this process: tells whether one ended while a message was on its way in. */
let ends = 0
/** Submitted by this process: not submitted again, even if the store will not let them go. */
const done = new Set<string>()

/** The attributes of the one leading <channel ...> tag and what follows it, or undefined if the text does not start with one. */
export function channelTag(text: string): { tag: Record<string, string>; body: string } | undefined {
  const open = /^\s*<channel((?:\s+[a-z_]+="[^"]*")*)\s*>/.exec(text)
  if (!open) return undefined
  const out: Record<string, string> = {}
  for (const m of (open[1] ?? '').matchAll(/([a-z_]+)="([^"]*)"/g)) {
    if (m[1]! in out) return undefined
    out[m[1]!] = m[2]!
  }
  return { tag: out, body: text.slice(open[0].length).replace(/<\/channel>\s*$/, '').trim() }
}

/** Whether this is the owner's own, not forwarded, private-chat message and no bare /command (the dashboard runs those). */
export function isOwn(text: string, owner: string): boolean {
  const read = channelTag(text)
  if (!owner || !read || /^\/\w+$/.test(read.body)) return false
  const { tag } = read
  return tag.user_id === owner && tag.chat_id === owner && !('forwarded' in tag)
}

const log = ($: EngineInterface, line: string) => $.ui.log(line, { to: 'debug' })

async function change($: EngineInterface, fn: (held: Held[]) => Held[]): Promise<Held[]> {
  for (let i = 0; i < MAX_TRIES; i++) {
    const now = await $.store.get(KEY, { isVersioned: true })
    const next = fn((now.value as Held[] | undefined) ?? [])
    if ((await $.store.set(KEY, next, { ifVersion: now.version })).isSet) return next
  }
  throw new Error('the store kept changing')
}

/** What is due now: judged again by today's settings, which may have changed since it was held. */
async function due($: EngineInterface, who: Who): Promise<Held[]> {
  const fits = (h: Held) =>
    Date.now() - h.at < MAX_AGE_MS && !done.has(h.text) && h.server === who.server && isOwn(h.text, who.owner)
  let saved: Held[] = []
  try {
    const all = ((await $.store.get(KEY)) as Held[] | undefined) ?? []
    saved = all.filter(fits)
    if (saved.length < all.length) await change($, now => now.filter(fits))
  } catch (error) {
    log($, `store: ${String(error)}`)
  }
  unsaved = unsaved.filter(h => fits(h) && !saved.some(s => s.text === h.text))
  return [...saved, ...unsaved].sort((a, b) => a.at - b.at)
}

/** Submits what is due. Whatever is not submitted stays for the next end of a turn. */
async function submitDue($: EngineInterface, who: Who): Promise<void> {
  const held = await due($, who)
  if (held.length === 0) return
  // Resolves when the new turn starts. A drop (after Esc) keeps them.
  const sent = await $.prompt.submit({ text: [...held.map(h => h.text), NOTE].join('\n'), asUser: true })
  if (sent.drop !== undefined) {
    log($, `kept ${held.length}: ${sent.drop}`)
    return
  }
  for (const h of held) done.add(h.text)
  await change($, all => all.filter(h => !done.has(h.text)))
}

/** Never throws, and looks once more for every end of a turn that came meanwhile. */
async function giveBack($: EngineInterface, who: Who): Promise<void> {
  again = true
  if (sending) return
  sending = true
  while (again) {
    again = false
    try {
      await submitDue($, who)
    } catch (error) {
      log($, `giving back failed: ${String(error)}`)
    }
  }
  sending = false
}

export const register: Register = (on, options) => {
  const who: Who = { owner: String(options.ownerId ?? ''), server: String(options.server ?? '') }

  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind !== 'channel') return next(e)
    const own = isOwn(e.text, who.owner)
    log($, `channel ${e.origin.server} turn=${e.turnId !== undefined} own=${own}`)
    if (!own || e.origin.server !== who.server || e.turnId === undefined) return next(e)
    const item: Held = { server: who.server, text: e.text, at: Date.now() }
    const before = ends
    // Held only once it is in: what a hook beneath refused must not come in by the other door, and the store holds up nobody.
    const entered = await next(e)
    if (entered.drop !== undefined) return entered
    try {
      await change($, all => [...all.filter(h => h.text !== e.text), item])
    } catch (error) {
      log($, `store: ${String(error)}`)
      unsaved.push(item)
    }
    if (ends !== before) void giveBack($, who)
    return entered
  })

  on('turn.complete', async ($, e, next) => {
    const ended = await next(e)
    if (e.agentId === undefined) {
      ends++
      void giveBack($, who)
    }
    return ended
  })

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    void giveBack($, who)
    return started
  })
}
