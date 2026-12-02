// What /api/updates/status reports, from store/update.last-result and the pidfile.
//
// update.sh writes an "in-progress" row just before its detached finalizer takes over, and the finalizer replaces
// it with the verdict. update.sh is gone by then (its pidfile with it), so the pidfile alone said "not running"
// for the whole restart and health check. And a finalizer that died before its _write used to leave the PREVIOUS
// run's verdict in the file, which a reader took for this run's (an install showed an old success
// through several failed updates). Here:
//   - a fresh in-progress row counts as running;
//   - an in-progress row older than any finalizer can take is reported as "unknown": the finalizer stopped
//     without a verdict, and nothing says whether the update applied or was rolled back.

export type LastResult = { status?: string; ts?: number; phase?: string; message?: string; old?: string; new?: string; code?: number }

// The finalizer's longest path: restart, 124 s of health check, the rollback's npm ci and build, a second restart
// and 124 s of health check (web/app.js UPDATE_POLL_CAP_MS budgets 548 s for the same path). Twice that, rounded up.
export const FINALIZER_STALE_MS = 20 * 60_000

export const UNKNOWN_MESSAGE =
  'The update finalizer stopped without a verdict, so it is not known whether the update applied or was rolled back. See store/update-finalize.log.'

export function effectiveUpdateStatus(
  result: LastResult | null,
  pidfilePresent: boolean,
  nowMs: number,
): { running: boolean; result: LastResult | null } {
  if (result?.status !== 'in-progress') return { running: pidfilePresent, result }
  const startedMs = typeof result.ts === 'number' ? result.ts * 1000 : NaN
  if (Number.isFinite(startedMs) && nowMs - startedMs < FINALIZER_STALE_MS) return { running: true, result }
  return { running: pidfilePresent, result: { ...result, status: 'unknown', message: UNKNOWN_MESSAGE } }
}
