import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { effectiveUpdateStatus, FINALIZER_STALE_MS, UNKNOWN_MESSAGE } from '../web/update-status.js'

// /api/updates/status from store/update.last-result and the pidfile.
const NOW = 1_800_000_000_000
const tsAgo = (ms: number) => Math.floor((NOW - ms) / 1000)

describe('effectiveUpdateStatus', () => {
  it('a verdict is passed through, running follows the pidfile', () => {
    for (const status of ['success', 'warning', 'rolled-back', 'failed']) {
      const r = { status, ts: tsAgo(1000), old: 'a', new: 'b' }
      expect(effectiveUpdateStatus(r, false, NOW)).toEqual({ running: false, result: r })
      expect(effectiveUpdateStatus(r, true, NOW)).toEqual({ running: true, result: r })
    }
    expect(effectiveUpdateStatus(null, false, NOW)).toEqual({ running: false, result: null })
  })

  it('a fresh in-progress row counts as running although update.sh (and its pidfile) is gone', () => {
    const r = { status: 'in-progress', phase: 'restart', ts: tsAgo(60_000) }
    expect(effectiveUpdateStatus(r, false, NOW)).toEqual({ running: true, result: r })
    const edge = { status: 'in-progress', ts: tsAgo(FINALIZER_STALE_MS - 1000) }
    expect(effectiveUpdateStatus(edge, false, NOW).running).toBe(true)
  })

  it('a stale in-progress row is "unknown", never a verdict, and no longer running', () => {
    const r = { status: 'in-progress', phase: 'restart', ts: tsAgo(FINALIZER_STALE_MS + 1000), old: 'a', new: 'b' }
    const got = effectiveUpdateStatus(r, false, NOW)
    expect(got.running).toBe(false)
    expect(got.result).toEqual({ ...r, status: 'unknown', message: UNKNOWN_MESSAGE })
  })

  it('an in-progress row without a usable ts is "unknown"', () => {
    expect(effectiveUpdateStatus({ status: 'in-progress' }, false, NOW).result?.status).toBe('unknown')
  })

  it('the stale limit covers the frontend poll budget (548 s) with room to spare', () => {
    expect(FINALIZER_STALE_MS).toBeGreaterThanOrEqual(2 * 548_000)
  })
})

describe('update.sh hands the verdict over (source pins)', () => {
  const UPDATE = readFileSync(join(__dirname, '..', '..', 'update.sh'), 'utf-8')

  it('writes an in-progress row before the finalizer takes over the result file', () => {
    const inProgress = UPDATE.indexOf('RESULT_STATUS="in-progress"; RESULT_MSG=""\nwrite_result 0')
    const launched = UPDATE.indexOf('\nFINALIZE_LAUNCHED=1\n')
    expect(inProgress).toBeGreaterThan(0)
    expect(launched).toBeGreaterThan(inProgress)
  })

  it('write_result renames a temp file over the result file (a reader never sees half a row)', () => {
    const start = UPDATE.indexOf('write_result() {')
    const body = UPDATE.slice(start, UPDATE.indexOf('\n}\n', start))
    expect(body).toContain('> "$RESULT_FILE.$$.tmp"')
    expect(body).toContain('mv -f "$RESULT_FILE.$$.tmp" "$RESULT_FILE"')
    expect(body).not.toMatch(/> "\$RESULT_FILE" /)
  })

  it('writes the finalizer to a temp file and renames it into place before launching it', () => {
    const tmp = UPDATE.indexOf('FINALIZE_SCRIPT="$FINALIZE_SCRIPT_PATH.$$.tmp"')
    const heredoc = UPDATE.indexOf(`cat > "$FINALIZE_SCRIPT" <<'FINALIZE_EOF'`)
    const mv = UPDATE.indexOf('mv -f "$FINALIZE_SCRIPT" "$FINALIZE_SCRIPT_PATH"')
    const back = UPDATE.indexOf('FINALIZE_SCRIPT="$FINALIZE_SCRIPT_PATH"\n', mv)
    const launch = UPDATE.indexOf('bash "$FINALIZE_SCRIPT"', back)
    expect(tmp).toBeGreaterThan(0)
    expect(heredoc).toBeGreaterThan(tmp)
    expect(mv).toBeGreaterThan(heredoc)
    expect(back).toBeGreaterThan(mv)
    expect(launch).toBeGreaterThan(back)
  })
})

describe('the dashboard never starts update.sh as an updater hop (source pin)', () => {
  const ROUTE = readFileSync(join(__dirname, '..', 'web', 'routes', 'updates.ts'), 'utf-8')

  it('the spawn environment drops every hop variable after copying process.env and before the spawn', () => {
    const start = ROUTE.indexOf('const updateEnv: NodeJS.ProcessEnv = { ...process.env')
    const spawnAt = ROUTE.indexOf("spawn('/bin/bash', [join(PROJECT_ROOT, 'update.sh')]", start)
    expect(start).toBeGreaterThan(0)
    expect(spawnAt).toBeGreaterThan(start)
    const between = ROUTE.slice(start, spawnAt)
    for (const v of ['MARVEEN_UPDATE_HOP_FROM', 'MARVEEN_UPDATE_HOP_STASHED', 'MARVEEN_UPDATE_HOP_PID']) {
      expect(between).toContain(`delete updateEnv['${v}']`)
    }
  })
})
