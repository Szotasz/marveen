import { describe, it, expect } from 'vitest'
import { shouldNotify, buildAgentPrompt } from '../heartbeat.js'

// HOOKFAILCLOSED1202 K8: while the owner's emergency switch (store/.gate-crash-failopen) is on, a FAILED gate lets
// the call through. The heartbeat reports it in every round, the night window included, so it cannot stay on
// unnoticed.

function data(gateFailOpen: boolean, ts: Date) {
  return {
    timestamp: ts,
    calendar: { ok: true as const, events: [] },
    kanban: { urgent: 0, in_progress: 0, waiting: 0, urgentLabels: [], waitingLabels: [] },
    system: { dbSizeMB: 50, dbWarning: false, gateFailOpen },
    tasks: { count: 0, nextRun: null },
  }
}

const QUIET_WEEKDAY = new Date(2026, 8, 2, 10, 0)
const NIGHT = new Date(2026, 8, 2, 23, 30)
const WEEKEND = new Date(2026, 8, 5, 11, 0)

describe('the gate emergency switch in the heartbeat', () => {
  it('control: a quiet round without the switch does not notify', () => {
    expect(shouldNotify(data(false, QUIET_WEEKDAY))).toBe(false)
    expect(shouldNotify(data(false, NIGHT))).toBe(false)
  })

  it('with the switch on, every round notifies: weekday, weekend, night', () => {
    for (const ts of [QUIET_WEEKDAY, WEEKEND, NIGHT]) expect(shouldNotify(data(true, ts))).toBe(true)
  })

  it('the prompt names the switch and how to turn it off; without it, nothing is said', () => {
    expect(buildAgentPrompt(data(true, QUIET_WEEKDAY))).toContain('KAPU VESZ-KAPCSOLO BE (store/.gate-crash-failopen)')
    expect(buildAgentPrompt(data(false, QUIET_WEEKDAY))).not.toContain('VESZ-KAPCSOLO')
  })
})
