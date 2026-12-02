// gate-verdict.mjs -- the verdict mark a gate leaves for the launcher (HOOKVERDICT1202).
//
// WHY. Claude Code treats exit 0 with an empty stdout as "allow". A gate whose main branch never ran looks exactly
// like that: the .mjs entry guard behind a symlinked or space-containing path compared two different spellings of the
// same file, did nothing and exited 0 (#3235). The launcher (gate-run.sh, switched on) therefore lets an exit 0 through
// only when the gate also left this mark, which it writes as the first step of its main branch.
//
// The mark goes to the file named by GATE_VERDICT_FILE, which only the launcher sets (it starts the gate from env -i).
// It is written ONLY into an existing, empty file called "verdict" inside a "gate-run.*" directory: the variable is
// otherwise free for whoever runs the gate, and a gate must never become a way to overwrite an arbitrary file.
// Without the variable, or with a path that does not qualify, nothing is written (a gate run outside the launcher).
import { closeSync, constants, fstatSync, openSync, writeSync } from 'node:fs'
import { basename, dirname } from 'node:path'

export const GATE_VERDICT_ENV = 'GATE_VERDICT_FILE'
// The launcher's one-time nonce, written into the mark: a mark without this run's nonce does not count.
export const GATE_VERDICT_NONCE_ENV = 'GATE_VERDICT_NONCE'

/** Mark that the gate's main branch started. Never throws; a gate must not fail because of its mark. */
export function markGateEntered(env = process.env) {
  const f = env[GATE_VERDICT_ENV]
  if (!f || basename(f) !== 'verdict' || !basename(dirname(f)).startsWith('gate-run.')) return false
  let fd = -1
  try {
    // O_NOFOLLOW: not through a symlink; no O_CREAT: only the launcher's own, already existing file.
    fd = openSync(f, constants.O_WRONLY | constants.O_NOFOLLOW)
    const st = fstatSync(fd)
    if (!st.isFile() || st.size !== 0) return false
    writeSync(fd, `entered ${env[GATE_VERDICT_NONCE_ENV] ?? ''}\n`)
    return true
  } catch {
    return false
  } finally {
    if (fd >= 0) try { closeSync(fd) } catch { /* nothing to do */ }
  }
}
