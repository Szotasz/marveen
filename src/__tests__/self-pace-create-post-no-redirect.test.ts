/**
 * #2354 security review: parseCurl lists -L / --location as a plain no-argument option, so a
 * create POST that follows redirects passed the creation-only exception. With -X POST curl repeats the method and the body on
 * every redirect (301/302/303 too), so the call is no longer the one POST to the create route that the gate proved.
 */
import { describe, it, expect } from 'vitest'

import {
  gateDecision,
  // @ts-expect-error: plain .mjs hook script, no types
} from '../../scripts/self-pace-gate.mjs'

const SELF_ON = { allowScheduleWrite: true, selfAgent: 'assistant' }
const BODY = `'{"agent":"assistant","name":"assistant-daily","cron":"0 9 * * *"}'`
const U = 'http://localhost:3420/api/schedules'
const denied = (command: string) => gateDecision('Bash', { command }, SELF_ON).deny

describe('the create POST does not follow redirects (-L / --location)', () => {
  it('control: the plain create POST is allowed with the flag and the own body', () => {
    expect(denied(`curl -q -X POST ${U} -d ${BODY}`)).toBe(false)
  })
  it('-L, --location and a cluster with L, before or after the URL, are denied', () => {
    expect(denied(`curl -q -L -X POST ${U} -d ${BODY}`), '-L').toBe(true)
    expect(denied(`curl -q --location -X POST ${U} -d ${BODY}`), '--location').toBe(true)
    expect(denied(`curl -q -sSL -X POST ${U} -d ${BODY}`), '-sSL').toBe(true)
    expect(denied(`curl -q -sL -X POST ${U} -d ${BODY}`), '-sL').toBe(true)
    // the digit flags -4 / -6 are no-argument options, so parseCurl reads the cluster one letter at a time
    expect(denied(`curl -q -4L -X POST ${U} -d ${BODY}`), '-4L').toBe(true)
    expect(denied(`curl -q -6L -X POST ${U} -d ${BODY}`), '-6L').toBe(true)
    expect(denied(`curl -q -s4L -X POST ${U} -d ${BODY}`), '-s4L').toBe(true)
    expect(denied(`curl -q -4sL -X POST ${U} -d ${BODY}`), '-4sL').toBe(true)
    expect(denied(`curl -q -4G -X POST ${U} -d ${BODY}`), '-4G (the same hole in the -G rule)').toBe(true)
    expect(denied(`curl -q -X POST ${U} -L -d ${BODY}`), 'L after the URL').toBe(true)
    expect(denied(`curl -q -L ${U} -d ${BODY}`), '-L without -X (the data makes it a POST)').toBe(true)
  })
  it('control: the usual create options are not over-denied (-sS, -m, --max-time, -4, a header)', () => {
    expect(denied(`curl -q -sS -m 10 -X POST ${U} -d ${BODY}`)).toBe(false)
    expect(denied(`curl -q -4 --max-time 10 -H 'Content-Type: application/json' -X POST ${U} -d ${BODY}`)).toBe(false)
  })
  it('the other redirect spellings stay denied through parseCurl (unknown option)', () => {
    for (const o of ['--location-trusted', '--post301', '--post302', '--post303', '--location=1', '--max-redirs 3']) {
      expect(denied(`curl -q ${o} -X POST ${U} -d ${BODY}`), o).toBe(true)
    }
  })
  it('a plain GET with -L stays as it was (no write, the read form is not the create exception)', () => {
    expect(denied(`curl -q -L ${U}`), 'GET -L').toBe(false)
  })
})
