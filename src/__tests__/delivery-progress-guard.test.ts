// Synthetic processing-evidence regression tests are implemented with the module.
import { describe, expect, it } from 'vitest';
import {
  assessDeliveryStall,
  type DeliveryProgress,
  type DeliveryStallInput,
  type DeliveryStallKind,
} from '../web/delivery-progress-guard.js';

const MINUTE = 60_000;
const SENT_AT = 1_700_000_000_000;
const GRACE = 5 * MINUTE;
/** Ten minutes after the send: every baseline sample is due. */
const NOW = SENT_AT + 10 * MINUTE;

const KINDS: DeliveryStallKind[] = ['unknown', 'not-due', 'processed', 'waiting', 'model-refusal', 'stalled'];

/** Stalled-eligible baseline: local, idle, quiet, anchored at waiting, silent since just before the send. */
const base = (overrides: Partial<DeliveryStallInput> = {}): DeliveryStallInput => ({
  pending: true,
  local: true,
  nowMs: NOW,
  sentAtMs: SENT_AT,
  graceMs: GRACE,
  paneState: 'idle',
  turnInFlight: false,
  hasChildProcesses: false,
  lastTurnActivityMs: SENT_AT - 1,
  progress: 'waiting',
  paneRefusal: false,
  ...overrides,
});

/** [scenario, expected kind, expected reason label, overrides applied to the baseline]. */
type Row = [string, DeliveryStallKind, string, Partial<DeliveryStallInput>];

function expectRows(rows: Row[]): void {
  it.each(rows)('%s -> %s (%s)', (_name, kind, reason, overrides) => {
    expect(assessDeliveryStall(base(overrides))).toEqual({ kind, reason });
  });
}

const NON_FINITE = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];

const nonFiniteRows: Row[] = NON_FINITE.flatMap((value): Row[] => [
  [`nowMs ${value}`, 'unknown', 'invalid-time', { nowMs: value }],
  [`sentAtMs ${value}`, 'unknown', 'invalid-time', { sentAtMs: value }],
  [`graceMs ${value}`, 'unknown', 'invalid-time', { graceMs: value }],
  [`lastTurnActivityMs ${value}`, 'unknown', 'activity-unknown', { lastTurnActivityMs: value }],
]);

/** Evidence that would independently force `unknown` from the evidence gate. */
const UNUSABLE: Partial<DeliveryStallInput> = {
  local: false,
  nowMs: Number.NaN,
  sentAtMs: Number.POSITIVE_INFINITY,
  graceMs: 0,
  paneState: 'unknown',
  turnInFlight: null,
  hasChildProcesses: null,
  lastTurnActivityMs: null,
  progress: 'unknown',
};

describe('assessDeliveryStall', () => {
  describe('settled messages are processed before any other gate', () => {
    expectRows([
      ['closed message', 'processed', 'message-closed', { pending: false }],
      ['observed progress', 'processed', 'progress-observed', { progress: 'progress' }],
      ['closed outranks observed progress', 'processed', 'message-closed', { pending: false, progress: 'progress' }],
      ['closed message with unusable evidence', 'processed', 'message-closed', { ...UNUSABLE, pending: false }],
      ['observed progress with unusable evidence', 'processed', 'progress-observed', { ...UNUSABLE, progress: 'progress' }],
    ]);
  });

  describe('returns unknown when the evidence cannot be trusted', () => {
    expectRows([
      ...nonFiniteRows,
      ['nowMs is not a number', 'unknown', 'invalid-time', { nowMs: undefined as unknown as number }],
      ['sentAtMs is not a number', 'unknown', 'invalid-time', { sentAtMs: 'soon' as unknown as number }],
      ['send time in the future', 'unknown', 'sent-in-future', { sentAtMs: NOW + 1 }],
      ['zero grace', 'unknown', 'invalid-grace', { graceMs: 0 }],
      ['negative grace', 'unknown', 'invalid-grace', { graceMs: -1 }],
      ['remote host', 'unknown', 'remote-host', { local: false }],
      ['unknown progress', 'unknown', 'progress-unknown', { progress: 'unknown' }],
      ['unrecognised progress label', 'unknown', 'progress-unknown', { progress: 'done?' as DeliveryProgress }],
      ['unknown liveness', 'unknown', 'liveness-unknown', { paneState: 'unknown' }],
      ['unknown turn', 'unknown', 'turn-unknown', { turnInFlight: null }],
      ['unknown child processes', 'unknown', 'child-processes-unknown', { hasChildProcesses: null }],
      ['null activity', 'unknown', 'activity-unknown', { lastTurnActivityMs: null }],
      ['zero activity', 'unknown', 'activity-unknown', { lastTurnActivityMs: 0 }],
      ['negative activity', 'unknown', 'activity-unknown', { lastTurnActivityMs: -1 }],
    ]);
  });

  describe('unknown outranks every later gate', () => {
    expectRows([
      ['future send inside the grace window', 'unknown', 'sent-in-future', { sentAtMs: NOW + 1 }],
      ['zero grace on a busy pane', 'unknown', 'invalid-grace', { graceMs: 0, paneState: 'busy' }],
      ['remote host with recent activity', 'unknown', 'remote-host', { local: false, lastTurnActivityMs: NOW }],
      ['unknown liveness with a refusal anchored', 'unknown', 'liveness-unknown', { paneState: 'unknown', progress: 'model-refusal' }],
      ['unknown turn with a pane refusal', 'unknown', 'turn-unknown', { turnInFlight: null, paneRefusal: true }],
      ['unknown child processes with unseen progress', 'unknown', 'child-processes-unknown', { hasChildProcesses: null, progress: 'unseen' }],
      ['null activity on a busy pane', 'unknown', 'activity-unknown', { paneState: 'busy', lastTurnActivityMs: null }],
      ['zero activity inside the grace window', 'unknown', 'activity-unknown', { nowMs: SENT_AT + GRACE - 1, lastTurnActivityMs: 0 }],
      ['negative activity with a pane refusal', 'unknown', 'activity-unknown', { paneRefusal: true, lastTurnActivityMs: -1 }],
    ]);
  });

  describe('is not due inside the grace window', () => {
    expectRows([
      ['one millisecond inside the grace window', 'not-due', 'within-grace', { nowMs: SENT_AT + GRACE - 1 }],
      ['sent just now', 'not-due', 'within-grace', { nowMs: SENT_AT }],
      ['grace outranks a busy pane', 'not-due', 'within-grace', { nowMs: SENT_AT + GRACE - 1, paneState: 'busy' }],
      ['grace outranks a dead pane', 'not-due', 'within-grace', { nowMs: SENT_AT + GRACE - 1, paneState: 'dead' }],
      ['grace outranks a turn in flight', 'not-due', 'within-grace', { nowMs: SENT_AT + GRACE - 1, turnInFlight: true }],
      ['grace outranks child processes', 'not-due', 'within-grace', { nowMs: SENT_AT + GRACE - 1, hasChildProcesses: true }],
      ['grace outranks a refusal', 'not-due', 'within-grace', { nowMs: SENT_AT + GRACE - 1, progress: 'model-refusal', paneRefusal: true }],
      ['grace outranks unseen progress', 'not-due', 'within-grace', { nowMs: SENT_AT + GRACE - 1, progress: 'unseen' }],
    ]);
  });

  describe('treats equality on the time boundaries as due and silent', () => {
    expectRows([
      ['age exactly equal to grace is due', 'stalled', 'idle-no-activity', { nowMs: SENT_AT + GRACE }],
      ['activity exactly at send time is silent', 'stalled', 'idle-no-activity', { lastTurnActivityMs: SENT_AT }],
      ['activity one millisecond after send is recent', 'waiting', 'activity-after-send', { lastTurnActivityMs: SENT_AT + 1 }],
      ['activity exactly now is recent', 'waiting', 'activity-after-send', { lastTurnActivityMs: NOW }],
      ['send time exactly equal to now is not future', 'not-due', 'within-grace', { nowMs: SENT_AT }],
      ['send time one millisecond after now is future', 'unknown', 'sent-in-future', { nowMs: SENT_AT - 1 }],
    ]);
  });

  describe('waits while the pane has something in flight', () => {
    expectRows([
      ['busy pane', 'waiting', 'pane-busy', { paneState: 'busy' }],
      ['dead pane', 'waiting', 'pane-dead', { paneState: 'dead' }],
      ['turn in flight', 'waiting', 'turn-in-flight', { turnInFlight: true }],
      ['child processes', 'waiting', 'child-processes', { hasChildProcesses: true }],
      ['activity after the send', 'waiting', 'activity-after-send', { lastTurnActivityMs: NOW }],
      ['busy outranks an anchored refusal', 'waiting', 'pane-busy', { paneState: 'busy', progress: 'model-refusal' }],
      ['turn in flight outranks a pane refusal', 'waiting', 'turn-in-flight', { turnInFlight: true, paneRefusal: true }],
      ['child processes outrank both refusal sources', 'waiting', 'child-processes', { hasChildProcesses: true, progress: 'model-refusal', paneRefusal: true }],
    ]);
  });

  describe('flags model-refusal as a diagnostic from either source', () => {
    expectRows([
      ['progress anchored at model-refusal', 'model-refusal', 'model-refusal', { progress: 'model-refusal' }],
      ['pane refusal with waiting progress', 'model-refusal', 'pane-refusal', { paneRefusal: true }],
      ['both sources at once', 'model-refusal', 'model-refusal', { progress: 'model-refusal', paneRefusal: true }],
      ['anchored refusal even when activity is recent', 'model-refusal', 'model-refusal', { progress: 'model-refusal', lastTurnActivityMs: NOW }],
      ['pane refusal even when activity is recent', 'model-refusal', 'pane-refusal', { paneRefusal: true, lastTurnActivityMs: NOW }],
      ['pane refusal needs anchored progress', 'waiting', 'unseen', { paneRefusal: true, progress: 'unseen' }],
      ['no refusal source means a quiet pane is stalled, not refused', 'stalled', 'idle-no-activity', {}],
    ]);
  });

  describe('stalls only on a quiet idle pane anchored at waiting', () => {
    expectRows([
      ['silent since just before the send', 'stalled', 'idle-no-activity', {}],
      ['silent for a very long time', 'stalled', 'idle-no-activity', { lastTurnActivityMs: 1 }],
      ['long overdue', 'stalled', 'idle-no-activity', { nowMs: SENT_AT + 24 * 60 * MINUTE }],
      ['unseen is never stalled', 'waiting', 'unseen', { progress: 'unseen' }],
      ['unseen with recent activity', 'waiting', 'activity-after-send', { progress: 'unseen', lastTurnActivityMs: NOW }],
      ['unseen on a busy pane', 'waiting', 'pane-busy', { progress: 'unseen', paneState: 'busy' }],
    ]);
  });

  describe('output contract', () => {
    it('returns exactly { kind, reason } with a constant kebab-case label', () => {
      const perKind: Record<DeliveryStallKind, DeliveryStallInput> = {
        processed: base({ pending: false }),
        unknown: base({ local: false }),
        'not-due': base({ nowMs: SENT_AT + 1 }),
        waiting: base({ paneState: 'busy' }),
        'model-refusal': base({ paneRefusal: true }),
        stalled: base(),
      };
      expect(Object.keys(perKind).sort()).toEqual([...KINDS].sort());
      for (const [kind, input] of Object.entries(perKind)) {
        const result = assessDeliveryStall(input);
        expect(KINDS).toContain(result.kind);
        expect(Object.keys(result).sort()).toEqual(['kind', 'reason']);
        expect(result.kind).toBe(kind);
        expect(result.reason).toMatch(/^[a-z]+(-[a-z]+)*$/);
      }
    });

    it('never echoes raw input strings in the reason', () => {
      const marker = 'RAW(INPUT)';
      const results = [
        assessDeliveryStall(base({ progress: marker as DeliveryProgress })),
        assessDeliveryStall(base({ paneState: marker as DeliveryStallInput['paneState'] })),
        assessDeliveryStall(base({ progress: marker as DeliveryProgress, paneRefusal: true })),
      ];
      for (const result of results) {
        expect(result.kind).toBe('unknown');
        expect(result.reason).not.toContain('RAW');
        expect(result.reason).not.toContain('(');
      }
    });

    it('is pure: the same input gives the same answer and is left untouched', () => {
      const input = Object.freeze(base({ progress: 'model-refusal', paneRefusal: true }));
      const first = assessDeliveryStall(input);
      expect(assessDeliveryStall(input)).toEqual(first);
      expect(first).toEqual({ kind: 'model-refusal', reason: 'model-refusal' });
    });

    it('never stalls or flags refusal without every required condition, across the full state space', () => {
      const violations: string[] = [];
      const tally: Record<string, number> = { stalled: 0, 'model-refusal': 0 };
      let checked = 0;
      const progresses: DeliveryProgress[] = ['unknown', 'unseen', 'waiting', 'progress', 'model-refusal'];
      const paneStates: DeliveryStallInput['paneState'][] = ['idle', 'busy', 'unknown', 'dead'];
      const flags: (boolean | null)[] = [true, false, null];
      const activities: (number | null)[] = [null, 0, SENT_AT - 1, SENT_AT, NOW];
      const clocks: [nowMs: number, sentAtMs: number][] = [
        [NOW, SENT_AT],
        [SENT_AT + GRACE - 1, SENT_AT],
      ];
      for (const progress of progresses)
        for (const paneState of paneStates)
          for (const turnInFlight of flags)
            for (const hasChildProcesses of flags)
              for (const lastTurnActivityMs of activities)
                for (const paneRefusal of [true, false])
                  for (const [nowMs, sentAtMs] of clocks) {
                    const input = { pending: true, local: true, nowMs, sentAtMs, graceMs: GRACE, paneState, turnInFlight, hasChildProcesses, lastTurnActivityMs, progress, paneRefusal };
                    const { kind } = assessDeliveryStall(input);
                    checked += 1;
                    const due = nowMs - sentAtMs >= GRACE;
                    const quiet = paneState === 'idle' && turnInFlight === false && hasChildProcesses === false;
                    const anchored = progress === 'waiting' || progress === 'model-refusal';
                    const silent = typeof lastTurnActivityMs === 'number' && lastTurnActivityMs <= sentAtMs;
                    if (kind === 'stalled') {
                      tally.stalled += 1;
                      if (!(quiet && due && progress === 'waiting' && silent && !paneRefusal)) violations.push(`stalled: ${JSON.stringify(input)}`);
                    }
                    if (kind === 'model-refusal') {
                      tally['model-refusal'] += 1;
                      if (!(quiet && due && anchored && (progress === 'model-refusal' || paneRefusal))) violations.push(`model-refusal: ${JSON.stringify(input)}`);
                    }
                  }
      expect(checked).toBe(3600);
      expect(violations).toEqual([]);
      expect(tally).toEqual({ stalled: 2, 'model-refusal': 9 });
    });
  });
});
