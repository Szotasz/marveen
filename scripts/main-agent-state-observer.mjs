#!/usr/bin/env node
// MAINSTATEOBS1212: the launch-command prefix that loads the agent-state-observer mod into the MAIN agent's
// session (the one scripts/channels.sh starts), so the dashboard's 7-day / 5-hour quota reading has a file from
// the agent that actually spends the quota. Opt-in, default OFF: MAIN_AGENT_STATE_OBSERVER=1 in .env.
//
// Usage: main-agent-state-observer.mjs <flag> <main agent id> [claude binary]
//   flag   the raw .env value; only the literal 1 turns it on
//   the CLI version comes from MARVEEN_CLAUDE_CLI_VERSION when that is set (empty = unmeasured, as on the other
//   probes), else from `<claude binary> --version`.
//
// Output contract, on fd 3 (callers pass MARVEEN_CONTRACT_FD=3 and redirect `3>&1 2>>log 1>&2`, as for
// main-agent-isolated-config.mjs): the ready-made `export ... && ` prefix (the same text sub-agents get from
// stateObserverLaunchEnv), or NOTHING. Every failure path prints nothing and exits 0, so the session starts
// exactly as before; one diagnostic line goes to stderr (the caller's log).
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { writeSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

process.env.LOG_LEVEL = 'silent'
const CONTRACT_FD = process.env.MARVEEN_CONTRACT_FD === '3' ? 3 : 1
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const [flag = '', agentId = '', claudeBin = ''] = process.argv.slice(2)

// POSIX single quote, the same shape as shSingleQuote in agent-process.ts (that module is not imported: it is heavy).
const quote = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`

// Not on: say nothing, load nothing (the common case, no dist import at all).
if (flag !== '1') process.exit(0)

try {
  const so = await import(pathToFileURL(join(projectRoot, 'dist', 'web', 'state-observer.js')).href)
  const cs = await import(pathToFileURL(join(projectRoot, 'dist', 'claude-cli-support.js')).href)
  let installed = null
  if (process.env.MARVEEN_CLAUDE_CLI_VERSION !== undefined) {
    installed = cs.parseClaudeVersion(process.env.MARVEEN_CLAUDE_CLI_VERSION)
  } else if (claudeBin) {
    try {
      installed = cs.parseClaudeVersion(execFileSync(claudeBin, ['--version'], { encoding: 'utf-8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] }))
    } catch { installed = null }
  }
  const d = so.decideMainAgentStateObserver({ flag, installedCli: installed })
  if (!d.load) {
    process.stderr.write(`main-agent-state-observer: not loading (${d.reason})\n`)
    process.exit(0)
  }
  if (!agentId) {
    process.stderr.write('main-agent-state-observer: not loading (no main agent id)\n')
    process.exit(0)
  }
  writeSync(CONTRACT_FD, so.stateObserverLaunchEnv(true, agentId, quote))
} catch (e) {
  process.stderr.write(`main-agent-state-observer: dist module load failed (${e && e.message}) -- the session starts without it\n`)
}
