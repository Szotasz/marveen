import { expect } from 'vitest'

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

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

/** Shell source pins still check their old bytes, after checking the new step
 * has the exact executable/id/CLI argv and duplicates the actual CLI flags.
 * PR 3497: the launch is `{ preflight || restore || :; } && CLI`. The restore step must be the exact
 * executable, script and file, and only the preflight's own flags may stand before it. */
export function originalShellLaunches(source: string, count: number): string {
  const prefix = '{ node $(sh_single_quote "$INSTALL_DIR/dist/web/api-helper-launch.js") $(sh_single_quote "${MAIN_AGENT_ID:-marveen}") $(sh_single_quote "$CLAUDE") '
  const restore = ' || node $(sh_single_quote "$INSTALL_DIR/scripts/api-helper-restore.cjs") $(sh_single_quote "$INSTALL_DIR/CLAUDE.md") || :; }'
  const re = new RegExp(escape(prefix) + '([^\\n]*?)' + escape(restore) + ' && (\\$CLAUDE(?:_Q)? )\\1(?="\\s*$)', 'gm')
  let seen = 0
  const original = source.replace(re, (_whole, flags: string, cli: string) => {
    expect(flags).toMatch(/^--dangerously-skip-permissions\$\{(?:EXTRA_SETTINGS_FLAG|SETTINGS_FLAG)\} \$\{MODEL_FLAG\}\$\{(?:CHANNELS_ARG|CHAN_ARG)\}$/)
    seen++
    return cli + flags
  })
  expect(seen, 'exact preflight/CLI pairs').toBe(count)
  return original
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

export function originalMainLaunch(command: string, projectRoot: string, name: string, cli: string): string {
  // PR 3497: the launch group is `{ preflight || restore || :; }`, the restore step is exact.
  const start = `{ ${quote(process.execPath)} ${quote(projectRoot + '/dist/web/api-helper-launch.js')} ${quote(name)} ${quote(cli)} `
  const restore = ` || ${quote(process.execPath)} ${quote(projectRoot + '/scripts/api-helper-restore.cjs')} ${quote(projectRoot + '/CLAUDE.md')} || :; }`
  expect(command.split(start)).toHaveLength(2)
  const [before, rest] = command.split(start)
  const boundary = ` &&  ${cli} `
  expect(rest.split(boundary)).toHaveLength(2)
  const [group, cliFlags] = rest.split(boundary)
  expect(group.endsWith(restore)).toBe(true)
  const flags = group.slice(0, -restore.length)
  expect(flags).not.toContain(' || ')
  // The main preflight deliberately omits resume/model: neither changes Read
  // policy. Everything affecting access (settings, tools, channels) is identical.
  expect(flags).toBe(cliFlags.replace(/^--continue /, '').replace(/ --model '(?:[^']|'\\'')*'/, ''))
  expect(before).toMatch(/ && $/)
  return before + cli + ' ' + cliFlags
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
