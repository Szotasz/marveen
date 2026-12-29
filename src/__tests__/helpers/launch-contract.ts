import { expect } from 'vitest'

export const AGENT_HELPER_FLAGS = '${continueFlag}${skipFlag}${excludeDynamicPromptFlag(name)}--model ${shSingleQuote(model)}${disallowedToolsFlag()} ${channelFlag}${worksourceFlags}${bashSandboxFlag}'
// PR 3497: the sixth argument is the CLAUDE.md whose receipt the restore step reads.
export const AGENT_HELPER_PREFIX = "${apiHelperLaunchPrefix(PROJECT_ROOT, name, apiHelperFlags, claudeBin(), startTarget, name === MAIN_AGENT_ID ? join(PROJECT_ROOT, 'CLAUDE.md') : join(agentDir(name), 'CLAUDE.md'))}"

/** Pin the factored arguments and remove ONLY the intentional preflight addition. */
export function originalAgentLaunchLine(source: string): string {
  expect(source.split('\n').find(l => l.trim().startsWith('const apiHelperFlags = '))?.trim()).toBe('const apiHelperFlags = `' + AGENT_HELPER_FLAGS + '`.trimEnd()')
  const line = source.split('\n').find(l => l.trim().startsWith('const buildLaunchCmd = '))!.trim()
  expect(line.split(AGENT_HELPER_PREFIX)).toHaveLength(2)
  expect(line).toContain('cd "${launchCwd}" && ' + AGENT_HELPER_PREFIX + '${claudeBin()} ${apiHelperFlags}')
  return line.replace(AGENT_HELPER_PREFIX, '').replace('${apiHelperFlags}', AGENT_HELPER_FLAGS)
}

/** Equalities parse an argument; other literal uses still count, including a
 * command on the same line as the parser comparison. No filename exemptions. */
export function launchCodeLines(source: string): string[] {
  return source.split('\n').filter(l => !/^\s*(?:#|\/\/|\*)/.test(l)).map(l =>
    l.replace(/\b[\w$]+\s*(?:===|!==|==|!=)\s*(['"])--dangerously-skip-permissions\1/g, '<argument comparison>')
      .replace(/(['"])--dangerously-skip-permissions\1\s*(?:===|!==|==|!=)\s*[\w$]+\b/g, '<argument comparison>'))
}

export function missingLaunchGuard(source: string, guard: RegExp): boolean {
  const code = launchCodeLines(source)
  return code.some(l => l.includes('--dangerously-skip-permissions')) && !code.some(l => guard.test(l))
}
