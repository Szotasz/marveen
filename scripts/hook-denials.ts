// Daily counts of what the gates denied, per rule and agent (src/web/hook-denial-scan.ts).
//
//   npm run hook-denials                 # last 7 days
//   npm run hook-denials -- --days 1     # narrower window
//   npm run hook-denials -- --json       # the same counts, machine-readable
//
// Read-only: it opens transcripts and prints rule names, agents, days and counts, never
// a command or a deny text. Exit 0 = the report was printed (a denial is a gate doing its
// job, not a failure), 2 = bad usage or a crash.

import { pathToFileURL } from 'node:url'
import { logger } from '../src/logger.js'
import { scanHookDenials } from '../src/web/hook-denial-scan.js'
import { parseArgs } from '../src/hook-failure-report.js'
import { USAGE, countDenials, renderDenials } from '../src/hook-denial-report.js'

function main(): void {
  const args = parseArgs(process.argv.slice(2))
  if (!args) {
    console.error(USAGE)
    process.exitCode = 2
    return
  }
  const scan = scanHookDenials({ sinceMs: args.windowMs })
  const { denials, ...counts } = scan
  console.log(args.json
    ? JSON.stringify({ ...counts, total: denials.length, rows: countDenials(denials) }, null, 2)
    : renderDenials(scan, args.windowMs))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main()
  } catch (err) {
    logger.error({ err }, 'hook-denials: crashed')
    process.exitCode = 2
  }
}
