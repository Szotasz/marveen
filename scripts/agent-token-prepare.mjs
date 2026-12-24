#!/usr/bin/env node
// AGENTTOKENS1104: the dashboard-token step for one agent, for watchdog.sh's restart, done by the SAME functions the
// dashboard's start uses (dist/web/agent-tokens.js): the owner's AGENT_TOKENS_FOR list decides, never a file on disk.
//
// Usage: node scripts/agent-token-prepare.mjs <agent-id>
// stdout: exactly one line, never a token value:
//   own=<path>        listed: start it with MARVEEN_TOKEN_FILE=<path>
//   unset             not listed, but some other agent is: start it without that variable
//   none              the list is empty (or the fleet-wide AGENT_TOKENS decides): the launch command stays as it was
//   refused=<reason>  do not start it
// Any failure (no dist) exits 1 with the reason on stderr; the watchdog then does not start the agent.
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
// The dashboard's logger writes to stdout, which here is the one-line answer (as in vault-resolve.mjs). Set before the import.
process.env.LOG_LEVEL = 'silent'
try {
  const name = String(process.argv[2] ?? '')
  const { prepareAgentToken, agentTokenMode, helperTokenEnv } = await import(join(projectRoot, 'dist', 'web', 'agent-tokens.js'))
  const t = prepareAgentToken(name)
  let line = 'none'
  if (t.kind === 'refused') line = `refused=${t.reason.replace(/\s+/g, ' ')}`
  else if (t.kind === 'own') line = `own=${t.path}`
  else if (agentTokenMode(name) === 'off' && helperTokenEnv(name, (s) => s) !== '') line = 'unset'
  process.stdout.write(`${line}\n`)
} catch (err) {
  process.stderr.write(`agent-token-prepare: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
}
