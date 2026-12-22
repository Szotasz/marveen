// Review #3357 item 6 (#3399): the desktop's answer is marked untrusted on the server, so the marking holds on every
// route that fetches it. A sub-agent holds its own token and lease key and can call /api/desktops/:id/call from Bash;
// before this, that route returned the screen and window text with no envelope at all.
//
// call: every text block of result.content is wrapped like wrapUntrustedFetch(); an image passes (it cannot carry a
// tag); only content and isError are kept (structuredContent is the desktop's own JSON, unmarked on the raw route, and
// the proxy never used it). tools: every string under a `description` key is wrapped; names and schemas stay.
//
// The answer names its marking in `envelope` (scheme, source, nonce, sentinel), so the marveen-desktop proxy can take
// it off again where the agent's PostToolUse envelope covers the tool, and the hook wraps exactly once. The sentinel is
// per answer: the proxy turns it back into a plain <untrusted> tag, so the hook still sees that the desktop text held a
// forged frame, and never sees a sentinel it would report as forged.
import { generateFetchNonce, newScrubSentinel, untrustedSourceAttr, wrapUntrustedWith } from '../prompt-safety.js'

export const DESKTOP_ENVELOPE_SCHEME = 'untrusted/1'
const MAX_DEPTH = 32

export type DesktopEnvelope = { scheme: typeof DESKTOP_ENVELOPE_SCHEME; source: string; nonce: string; sentinel: string }

function newEnvelope(source: string): DesktopEnvelope {
  return { scheme: DESKTOP_ENVELOPE_SCHEME, source: untrustedSourceAttr(source), nonce: generateFetchNonce(), sentinel: newScrubSentinel() }
}

const wrap = (env: DesktopEnvelope, text: string) => wrapUntrustedWith(env.source, text, env.nonce, env.sentinel)

/** The call answer: the result with its text blocks wrapped, and the marking it carries. */
export function markDesktopResult(desktopId: string, tool: string, value: unknown): { result: unknown; envelope: DesktopEnvelope } {
  const envelope = newEnvelope(`desktop:${desktopId}:${tool}`)
  const r = (value && typeof value === 'object' ? value : {}) as { content?: unknown; isError?: unknown }
  const content = Array.isArray(r.content)
    ? r.content.map((b) => {
      const block = b as { type?: unknown; text?: unknown }
      return block && block.type === 'text' && typeof block.text === 'string' ? { ...block, text: wrap(envelope, block.text) } : b
    })
    : []
  return { result: { content, ...(r.isError === true ? { isError: true } : {}) }, envelope }
}

function wrapDescriptions(node: unknown, env: DesktopEnvelope, depth: number): unknown {
  if (depth > MAX_DEPTH) return node
  if (Array.isArray(node)) return node.map((n) => wrapDescriptions(n, env, depth + 1))
  if (!node || typeof node !== 'object') return node
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    out[k] = k === 'description' && typeof v === 'string' ? wrap(env, v) : wrapDescriptions(v, env, depth + 1)
  }
  return out
}

/** The tools answer: every description wrapped, and the marking it carries. */
export function markDesktopTools(desktopId: string, value: unknown): { tools: unknown; envelope: DesktopEnvelope } {
  const envelope = newEnvelope(`desktop:${desktopId}:tools`)
  return { tools: wrapDescriptions(value, envelope, 0), envelope }
}
