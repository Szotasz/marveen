// HOOKONFAILURE1203: Claude Code's command-hook `onFailure` field defaults to "continue". A hook that cannot start
// (missing script or interpreter), hits Claude Code's own timeout, exits with anything but 0/2, or prints invalid JSON
// is then reported and the guarded action GOES AHEAD. Only "block" turns those outcomes into exit 2. Source: read, not
// run: the `onFailure` handling and its messages extracted from the installed CLI binary (2.1.332, `strings`), and the
// hooks reference. Our fail-closed tail (failClosedGateRun) already maps a bad exit status to 2, but it cannot act
// when the shell never starts or when Claude Code kills it at the hook timeout first.
//
// A CLI older than the field (2.1.112, the pin on hosts without AVX) does not know `onFailure`. Its hook schemas are
// plain zod objects (strip mode) and the settings loader keeps the parsed result, so the unknown key is dropped on
// load: the gate still runs and exit 2 still denies; only the extra hardening is missing there (read from its cli.js,
// not run).
//
// Every fail-closed gate therefore carries `onFailure: "block"`. The one marker that tells a fail-closed gate from an
// intentionally fail-open hook is FAIL_CLOSED_MARK in its command: failClosedGateRun always writes it, the fail-open
// forms (`[ -f X ] && exec ...; exit 0`, the plain browser-content-notice call, channel-image-resize) never do. The
// field is decided by that marker and nothing else, so a fail-open hook can never be turned into a blocking one here
// (channel-image-resize under "block" would stop every Read on a resizer failure).
//
// Lives in its own module, not in agent-scaffold.ts: extra-hook-entries.ts and agent-worker.ts need it too, and
// agent-scaffold.ts already imports extra-hook-entries.ts (no import cycle).
import { FAIL_CLOSED_MARK } from './hook-registration-guard.js'

export const GATE_ON_FAILURE = 'block' as const

/** True when a handler is a command hook whose command carries the fail-closed marker. */
export function isFailClosedHandler(handler: unknown): boolean {
  if (!handler || typeof handler !== 'object' || Array.isArray(handler)) return false
  const h = handler as { type?: unknown; command?: unknown }
  return h.type === 'command' && typeof h.command === 'string' && h.command.includes(FAIL_CLOSED_MARK)
}

/**
 * Idempotent, in place: every fail-closed command handler (see isFailClosedHandler) in every event and matcher group
 * of `settings.hooks` gets `onFailure: "block"`. A handler without the marker is never touched. Returns whether
 * anything changed, so a caller that writes only on change also writes for this.
 *
 * A marked handler that says `onFailure: "continue"` (or any other value) is set to "block" as well: the marker is
 * written only by the fail-closed builder, so "continue" there contradicts the command's own contract (a broken gate
 * must deny, not let the call through) and can only be a stale or hand-edited value.
 */
export function markFailClosedHandlers(settings: Record<string, unknown>): boolean {
  const hooks = settings?.hooks
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return false
  let changed = false
  for (const groups of Object.values(hooks as Record<string, unknown>)) {
    if (!Array.isArray(groups)) continue
    for (const group of groups) {
      const handlers = (group as { hooks?: unknown } | null)?.hooks
      if (!Array.isArray(handlers)) continue
      for (const h of handlers) {
        if (!isFailClosedHandler(h)) continue
        const rec = h as Record<string, unknown>
        if (rec.onFailure !== GATE_ON_FAILURE) {
          rec.onFailure = GATE_ON_FAILURE
          changed = true
        }
      }
    }
  }
  return changed
}
