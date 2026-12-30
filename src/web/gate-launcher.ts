// HOOKFAILCLOSED1202: the python3 the gate launcher (scripts/hooks/gate-run.sh) runs python gates with.
//
// The launcher never resolves a bare `python3` on the agent's PATH: a file of that name in a writable directory
// early on that PATH would run instead of the gate, exit 0 and allow the call. The dashboard records, at start,
// the python3 its own PATH resolves to (the same interpreter it installs the hooks for), one absolute path on
// one line, read-only. The file is on the db-write-gate's protected list. Without a usable record the launcher
// tries the usual system locations, and with none it denies.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { STORE_DIR } from '../config.js'
import { atomicWriteFileSync } from './atomic-write.js'

export const HOOK_PYTHON_PATH = join(STORE_DIR, '.hook-python')

/** The absolute python3 the dashboard's own PATH resolves to, or null. */
export function resolveDashboardPython(env: NodeJS.ProcessEnv = process.env): string | null {
  const r = spawnSync('/bin/sh', ['-c', 'command -v python3'], { encoding: 'utf-8', env, timeout: 5000 })
  const p = (r.stdout ?? '').trim()
  return r.status === 0 && isAbsolute(p) && !p.includes('\n') ? p : null
}

/** Write the record when it changed. Returns true on a write, false when unchanged or nothing was found. */
export function recordHookPython(python: string | null = resolveDashboardPython(), file = HOOK_PYTHON_PATH): boolean {
  if (!python) return false
  const data = `${python}\n`
  try { if (readFileSync(file, 'utf-8') === data) return false } catch { /* missing or unreadable: write it */ }
  atomicWriteFileSync(file, data, { mode: 0o444 })
  return true
}
