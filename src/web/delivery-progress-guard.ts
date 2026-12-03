// Delivery processing evidence and conservative idle-stall decisions.
/**
 * Pure idle-stall decision for one delivered message.
 *
 * No IO, side effects, prompts, retries or restarts happen here: the caller owns every action.
 * `model-refusal` is a diagnostic label only and never authorises one.
 */

export type DeliveryProgress = 'unknown' | 'unseen' | 'waiting' | 'progress' | 'model-refusal';

export interface DeliveryStallInput {
  /** The message still awaits a response. */
  readonly pending: boolean;
  /** The pane runs on this host. */
  readonly local: boolean;
  readonly nowMs: number;
  readonly sentAtMs: number;
  /** Minimum age before a quiet pane may count as stalled. */
  readonly graceMs: number;
  readonly paneState: 'idle' | 'busy' | 'unknown' | 'dead';
  readonly turnInFlight: boolean | null;
  readonly hasChildProcesses: boolean | null;
  /** Epoch ms of the pane's last turn activity; null when unknown. */
  readonly lastTurnActivityMs: number | null;
  readonly progress: DeliveryProgress;
  readonly paneRefusal: boolean;
}

export type DeliveryStallKind = 'unknown' | 'not-due' | 'processed' | 'waiting' | 'model-refusal' | 'stalled';

/** Fixed labels only; never assembled from input values. */
export type DeliveryStallReason =
  | 'message-closed'
  | 'progress-observed'
  | 'invalid-time'
  | 'sent-in-future'
  | 'invalid-grace'
  | 'remote-host'
  | 'progress-unknown'
  | 'liveness-unknown'
  | 'turn-unknown'
  | 'child-processes-unknown'
  | 'activity-unknown'
  | 'within-grace'
  | 'pane-busy'
  | 'pane-dead'
  | 'turn-in-flight'
  | 'child-processes'
  | 'model-refusal'
  | 'pane-refusal'
  | 'activity-after-send'
  | 'idle-no-activity'
  | 'unseen'
  | 'undetermined';

export interface DeliveryStallAssessment {
  readonly kind: DeliveryStallKind;
  readonly reason: DeliveryStallReason;
}

const decide = (kind: DeliveryStallKind, reason: DeliveryStallReason): DeliveryStallAssessment => ({ kind, reason });

/** Gates run top to bottom; the first match decides. */
export function assessDeliveryStall(input: DeliveryStallInput): DeliveryStallAssessment {
  const {
    pending,
    local,
    nowMs,
    sentAtMs,
    graceMs,
    paneState,
    turnInFlight,
    hasChildProcesses,
    lastTurnActivityMs,
    progress,
    paneRefusal,
  } = input;

  // Settled messages need no further evidence.
  if (!pending) return decide('processed', 'message-closed');
  if (progress === 'progress') return decide('processed', 'progress-observed');

  // Untrusted evidence is never guessed at, whatever the later gates would have said.
  if (!Number.isFinite(nowMs) || !Number.isFinite(sentAtMs) || !Number.isFinite(graceMs)) {
    return decide('unknown', 'invalid-time');
  }
  if (sentAtMs > nowMs) return decide('unknown', 'sent-in-future');
  if (graceMs <= 0) return decide('unknown', 'invalid-grace');
  if (!local) return decide('unknown', 'remote-host');
  if (progress !== 'unseen' && progress !== 'waiting' && progress !== 'model-refusal') {
    return decide('unknown', 'progress-unknown');
  }
  if (paneState !== 'idle' && paneState !== 'busy' && paneState !== 'dead') {
    return decide('unknown', 'liveness-unknown');
  }
  if (typeof turnInFlight !== 'boolean') return decide('unknown', 'turn-unknown');
  if (typeof hasChildProcesses !== 'boolean') return decide('unknown', 'child-processes-unknown');
  if (lastTurnActivityMs === null || !Number.isFinite(lastTurnActivityMs) || lastTurnActivityMs <= 0) {
    return decide('unknown', 'activity-unknown');
  }

  const ageMs = nowMs - sentAtMs;
  if (ageMs < graceMs) return decide('not-due', 'within-grace');

  if (paneState === 'busy') return decide('waiting', 'pane-busy');
  if (paneState === 'dead') return decide('waiting', 'pane-dead');
  if (turnInFlight) return decide('waiting', 'turn-in-flight');
  if (hasChildProcesses) return decide('waiting', 'child-processes');

  // A refusal anchored in waiting/model-refusal progress outranks recent activity. Diagnostic only.
  const quiet = paneState === 'idle' && !turnInFlight && !hasChildProcesses;
  const anchored = progress === 'waiting' || progress === 'model-refusal';
  if (quiet && anchored && progress === 'model-refusal') return decide('model-refusal', 'model-refusal');
  if (quiet && anchored && paneRefusal) return decide('model-refusal', 'pane-refusal');

  if (lastTurnActivityMs > sentAtMs) return decide('waiting', 'activity-after-send');
  if (quiet && progress === 'waiting' && ageMs >= graceMs && lastTurnActivityMs <= sentAtMs) {
    return decide('stalled', 'idle-no-activity');
  }
  if (progress === 'unseen') return decide('waiting', 'unseen');
  return decide('unknown', 'undetermined');
}
