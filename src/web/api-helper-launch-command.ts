import { join } from 'node:path'
import type { TmuxTarget } from './agent-process.js'

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/** `flags` is the launcher's existing, shell-escaped Claude argument string.
 * Reuse it verbatim for the preflight and CLI so settings/disallowed tools agree.
 *
 * PR 3497: the preflight is no longer a condition of the launch. On a missing or failing
 * preflight, scripts/api-helper-restore.cjs puts the complete inline Dashboard guidance back
 * from the receipt and the CLI follows with the same flags. What precedes the group is still
 * `&&`-joined, so a failed setup step still stops the launch, and the pane's exit code is the
 * CLI's own. The trailing `|| :` keeps even a missing restore script from stopping the launch
 * (node exits 1 for a file it cannot find).
 */
export function apiHelperLaunchPrefix(
  projectRoot: string, name: string, flags: string, claudeExecutable: string, target: TmuxTarget | undefined,
  claudeMdPath: string,
): string {
  // The start-time scaffold has already restored complete inline instructions.
  // The router's private runtime is not proven executable as another user or
  // on another host; those launches keep the fallback and their existing CLI.
  if (target?.host || target?.runAsUser) return ''
  const preflight = `${quote(process.execPath)} ${quote(join(projectRoot, 'dist/web/api-helper-launch.js'))} ${quote(name)} ${quote(claudeExecutable)} ${flags}`
  const restore = `${quote(process.execPath)} ${quote(join(projectRoot, 'scripts', 'api-helper-restore.cjs'))} ${quote(claudeMdPath)}`
  return `{ ${preflight} || ${restore} || :; } && `
}
