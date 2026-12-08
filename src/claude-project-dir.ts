import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
// Claude Code stores a session's transcripts under
// <config root>/projects/<encoded working dir>/. This module is the ONE
// encoder for that directory name; every reader and launcher in the tree
// imports it, so the rule cannot drift again (UTKODOLODIVERG922: two narrower
// rules lived here side by side and agreed only by coincidence).
//
// MEASURED on Claude Code 2.1.278 (2026-09-22): sessions started in scratch
// working directories with a throwaway CLAUDE_CONFIG_DIR, and the directory
// the CLI created read back:
//   .../scratchpad/enc_probe dir+plus@at.v2~x  ->  ...-scratchpad-enc-probe-dir-plus-at-v2-x
//   .../scratchpad/enc__two  sp.éÁ-Z9          ->  ...-scratchpad-enc--two--sp----Z9
// Every character outside [a-zA-Z0-9-] becomes ONE '-': underscore, space,
// '+', '@', '.', '~' and accented letters alike, one dash per code point, no
// run-collapsing, existing dashes kept, the leading '/' included (which is why
// every encoded name starts with '-').
//
// The two rules this replaces -- replace '/' and '.' only, and replace '/'
// only -- give the SAME name for every path made of [a-zA-Z0-9-/.], which is
// every path the fleet had ever run on (/Users/<name>/ClaudeClaw, agents/<id>
// with [a-z0-9-] ids, /root/marveen-develop-test, /home/<user>/marveen). They
// diverge on an underscore, a space or an accented letter in the install path
// or the user name, where they name a directory Claude Code never creates and
// every reader on it (context counter, active model, conversation view,
// inbound probe, --continue decision) silently measures nothing.
//
// Zero imports on purpose: the encoder is pure and must stay trivially
// testable and importable from the launcher, the readers and the tests alike.
export function encodeClaudeProjectDir(absPath: string): string {
  return absPath.replace(/[^a-zA-Z0-9-]/g, '-')
}

/**
 * ISSUE3056 (#3086 M1): whether a Claude Code project folder holds a session, i.e. at least one *.jsonl transcript
 * directly in it. The folder alone is not enough: an imported file memory creates <project>/memory/ before the
 * agent ever ran (with no .git, or a stub .git, the memory slug IS the project folder), and `--continue` on a folder
 * without a session makes claude exit at once.
 */
export function projectDirHasSession(projectDir: string): boolean {
  try {
    return readdirSync(projectDir, { withFileTypes: true }).some((e) => e.isFile() && e.name.endsWith('.jsonl'))
  } catch {
    return false
  }
}

/**
 * The newest *.jsonl transcript directly in a Claude Code project folder (by mtime; a tie goes to the greater name):
 * the one `claude --continue` would resume, named in the launch log. Null for a missing/unreadable folder or one
 * without a transcript. Never throws.
 */
export function latestSession(projectDir: string): { id: string; mtimeMs: number } | null {
  try {
    let best: { name: string; mtimeMs: number } | null = null
    for (const e of readdirSync(projectDir, { withFileTypes: true })) {
      if (!e.isFile() || !e.name.endsWith('.jsonl')) continue
      let mtimeMs: number
      try { mtimeMs = statSync(join(projectDir, e.name)).mtimeMs } catch { continue }
      if (!best || mtimeMs > best.mtimeMs || (mtimeMs === best.mtimeMs && e.name > best.name)) best = { name: e.name, mtimeMs }
    }
    return best ? { id: best.name.slice(0, -'.jsonl'.length), mtimeMs: best.mtimeMs } : null
  } catch {
    return null
  }
}
