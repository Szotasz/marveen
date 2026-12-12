import { join } from 'node:path'

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/** `flags` is the launcher's existing, shell-escaped Claude argument string.
 * Reuse it verbatim for the preflight and CLI so settings/disallowed tools agree.
 */
export function apiHelperLaunchPrefix(projectRoot: string, name: string, flags: string, claudeExecutable: string): string {
  return `${quote(process.execPath)} ${quote(join(projectRoot, 'dist/web/api-helper-launch.js'))} ${quote(name)} ${quote(claudeExecutable)} ${flags} && `
}
