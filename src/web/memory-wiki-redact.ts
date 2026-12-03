// Display mask for the Memory Wiki page (src/web/routes/memory-wiki.ts).
//
// The wiki shows memories, daily-log entries, the owner's channel messages (conversation_log) and the
// agent's file memory. Any of them can hold a secret someone pasted or an agent saved, so every string
// the wiki sends is masked here first. Only the matched secret is replaced; the text around it stays.
//
// It reuses the shapes the repo already keeps, so they cannot drift apart:
//   - SECRET_PATTERNS (security/secret-gate.ts), the commit gate's own list, as global copies
//   - redactLogMessage (logger.ts): Bearer/Basic headers, name=value and JSON secret fields, Anthropic,
//     GitHub, agent device and Telegram bot tokens, JWTs
//   - redact (tool-input-preview.ts): `<word ending in token|secret|password|api_key|auth>: value`,
//     credentials in a URL, CLI password flags, 32+ hex runs
// and adds what none of them covers and a memory or a chat message is likely to hold:
//   - a private key block (the whole block, not only its header)
//   - vendor key shapes outside those lists (Google API key, GitLab, Slack app, AWS key id)
//   - a password or key given with a Hungarian label ("jelszó: ...", "API-kulcs = ...")
//   - an opaque credential: a run with a 24+ character random-looking piece mixing upper case, lower case
//     and digits (a slug, a file name or a path is cut at - _ . / and its pieces are short words)
// agent-transcript.ts maskSecrets is deliberately not used: its label pass needs no separator, so on prose
// it masked file names such as "fleet-oauth-token-headless.md" (measured on a live install).
//
// Biased towards false positives: a masked word costs a reader a little context, a missed key cannot be
// taken back. Known false positives: a 32+ hex id (a Notion page id, a full commit hash) and the word after
// "Basic". Known limits: a secret shorter than the shapes above (a short password with no label), or one
// split across lines or entries, is not recognised.
import { redactLogMessage } from '../logger.js'
import { SECRET_PATTERNS } from '../security/secret-gate.js'
import { redact as redactKeyValue } from './tool-input-preview.js'

export const MASK = '[REDACTED]'

const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g
// The gate asks "is there one?", so its patterns are single-match; a mask must replace every occurrence.
const GATE_PATTERNS: RegExp[] = SECRET_PATTERNS.map(({ pattern }) =>
  new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g'))
const VENDOR_KEYS = /(?<![A-Za-z0-9])(?:AIza[0-9A-Za-z_-]{30,}|glpat-[A-Za-z0-9_-]{16,}|xapp-[A-Za-z0-9-]{10,}|A[KS]IA[0-9A-Z]{16})/g
// Hungarian labels. A separator (: or =) is required, so prose such as "a jelszó megváltozott" stays.
const HU_LABELLED = /(\b(?:jelsz[óo]t?|jelszava|jelszavam|jelszavunk|pin(?:[- ]?k[óo]d)?|api[- ]?kulcs(?:a|ot)?|titkos kulcs(?:a|ot)?|hozz[áa]f[ée]r[ée]si (?:kulcs|k[óo]d)(?:a|ot)?)\s*[:=]\s*['"„]?)[^\s'",;”]{3,}/gi
const OPAQUE_RUN = /[A-Za-z0-9+/_.-]{24,}={0,2}/g
const mixed = (s: string) => /[A-Z]/.test(s) && /[a-z]/.test(s) && /[0-9]/.test(s)

function maskOpaque(run: string): string {
  // Only the random-looking pieces are masked, so a path or a URL keeps its readable parts.
  return run.split(/([-_./])/).map(p => (p.length >= 24 && mixed(p) ? MASK : p)).join('')
}

/** The text with every secret-shaped part replaced by [REDACTED]. Idempotent. */
export function maskForDisplay(text: string): string {
  if (typeof text !== 'string' || text === '') return text
  let out = text.replace(PRIVATE_KEY_BLOCK, MASK)
  for (const re of GATE_PATTERNS) out = out.replace(re, MASK)
  out = redactLogMessage(out)
  out = redactKeyValue(out)
  out = out.replace(VENDOR_KEYS, MASK)
  out = out.replace(HU_LABELLED, (_m, label: string) => label + MASK)
  return out.replace(OPAQUE_RUN, maskOpaque)
}

/** A copy of a JSON-ready value with every string in it masked (object keys are left as they are). */
export function maskDeep<T>(value: T, depth = 0): T {
  if (typeof value === 'string') return maskForDisplay(value) as unknown as T
  if (value === null || typeof value !== 'object') return value
  // Deeper than any wiki answer goes: drop it rather than send it unmasked.
  if (depth > 12) return MASK as unknown as T
  if (Array.isArray(value)) return value.map((v) => maskDeep(v, depth + 1)) as unknown as T
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = maskDeep(v, depth + 1)
  return out as T
}
