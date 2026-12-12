import { join } from 'node:path'
import type { TmuxTarget } from './agent-process.js'

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/** `flags` is the launcher's existing, shell-escaped Claude argument string.
 * Reuse it verbatim for the preflight and CLI so settings/disallowed tools agree.
 */
export function apiHelperLaunchPrefix(projectRoot: string, name: string, flags: string, claudeExecutable: string, target?: TmuxTarget): string {
  // The start-time scaffold has already restored complete inline instructions.
  // The router's private runtime is not proven executable as another user or
  // on another host; those launches keep the fallback and their existing CLI.
  if (target?.host || target?.runAsUser) return ''
  return `${quote(process.execPath)} ${quote(join(projectRoot, 'dist/web/api-helper-launch.js'))} ${quote(name)} ${quote(claudeExecutable)} ${flags} && `
}
