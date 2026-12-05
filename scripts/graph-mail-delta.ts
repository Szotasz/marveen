// Thin entry: argument validation, the bounded transport, every message and every exit code live in src/graph-mail-delta-cli.ts.
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runGraphMailDeltaCli } from '../src/graph-mail-delta-cli.js'
import { graphFetch, loadCredentials } from '../src/graph-client.js'

// Only run when this file is the launched module; a bare import has no effect and reads no configuration.
const invokedAsMain = (): boolean => {
  const entry = process.argv[1]
  if (entry === undefined || entry === '') return false
  const absolute = resolve(entry)
  if (import.meta.url === pathToFileURL(absolute).href) return true
  try { return import.meta.url === pathToFileURL(realpathSync(absolute)).href } catch { return false }
}

const main = async (): Promise<void> => {
  const result = await runGraphMailDeltaCli(process.argv.slice(2), { loadCredentials: () => loadCredentials('graph-mail-delta'), graphFetch })
  if (result.stdout !== '') process.stdout.write(`${result.stdout}\n`)
  if (result.stderr !== '') process.stderr.write(`${result.stderr}\n`)
  process.exitCode = result.code
}

if (invokedAsMain()) void main().catch(() => { process.stderr.write('MAIL_DELTA_UNAVAILABLE\n'); process.exitCode = 1 })
