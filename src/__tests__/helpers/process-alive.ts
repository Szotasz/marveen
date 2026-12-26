import { readFileSync } from 'node:fs'

// kill(pid, 0) also answers for a zombie: a process that has ended and that nobody has reaped. An orphan stays one for
// ever where init does not reap (a cloud container), so its state is read first. No /proc (macOS): the signal decides.
export function processAlive(pid: number): boolean {
  let stat = ''
  try { stat = readFileSync(`/proc/${pid}/stat`, 'utf-8') } catch { /* gone, or no /proc */ }
  if (/\) [ZX] [^)]*$/.test(stat)) return false
  try { process.kill(pid, 0); return true } catch { return false }
}
