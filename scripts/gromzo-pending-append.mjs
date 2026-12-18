#!/usr/bin/env node
// gromzo-pending-append.mjs -- keep a script's owner notification for the main agent's Gromzo channel
// (SLACKNOTIFYGROMZO1218).
//
//   node scripts/gromzo-pending-append.mjs --origin "notify.sh (bence)" -- "text"
//
// Appends ONE line to store/gromzo-owner-alerts.script.pending.jsonl, in the format of dist/gromzo-pending-line.js
// (the same module the dashboard reads it with), as one append (two scripts at once cannot leave half a line), the
// file 0600 when this creates it. The dashboard sweep hands it to the main agent, as data with its origin, once the
// main agent's Gromzo channel is seen alive. Nothing is sent from here.
//
// Prints ONE JSON line. Exit 0 = kept (dashboard: "up" when its port answered, "down" when not: then the line waits
// until it runs); 1 = not kept (the file is full, the build is missing, or the write failed); 2 = not kept on purpose
// (--require-live and the dashboard has not seen the Gromzo channel alive in the last minutes).
//
//   node scripts/gromzo-pending-append.mjs --check-live
//
// Only the --require-live check, nothing written (NOTIFYGROMZOFOLLOW1218: notify.sh's agent branch sends its line as
// an inter-agent message instead): exit 0 = alive a moment ago, 2 = not, 1 = no build.
import { appendFileSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const out = (o, code) => { process.stdout.write(JSON.stringify(o) + '\n'); process.exit(code) }

const args = process.argv.slice(2)
let origin = 'szkript'
let requireLive = false
let checkOnly = false
const rest = []
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--origin') origin = args[++i] ?? origin
  else if (args[i] === '--require-live') requireLive = true
  else if (args[i] === '--check-live') { requireLive = true; checkOnly = true }
  else if (args[i] === '--') { rest.push(...args.slice(i + 1)); break }
  else rest.push(args[i])
}
const text = rest.join(' ')
if (!checkOnly && !text.trim()) out({ ok: false, error: 'usage: empty text' }, 1)

let fmt
try {
  fmt = await import(join(root, 'dist', 'gromzo-pending-line.js'))
} catch (err) {
  out({ ok: false, error: `no build: ${err instanceof Error ? err.message : String(err)}` }, 1)
}
// --require-live (notify.sh's "on" mode): only while the dashboard saw the Gromzo channel alive a moment ago; otherwise
// nothing is written and the caller sends the old way (exit 2, like slack-notify.mjs's "nothing to do").
if (requireLive) {
  let raw = ''
  try { raw = readFileSync(join(root, 'store', fmt.GROMZO_LIVE_FILE), 'utf-8') } catch { /* no verdict */ }
  if (!fmt.gromzoLiveFresh(raw, Date.now())) out({ ok: false, skipped: true, reason: 'not_live' }, 2)
}
if (checkOnly) out({ ok: true, live: true }, 0)
const file = join(root, 'store', fmt.GROMZO_SCRIPT_PENDING_FILE)
let waiting = 0
try { waiting = readFileSync(file, 'utf-8').split('\n').filter(Boolean).length } catch { /* absent */ }
if (waiting >= fmt.GROMZO_PENDING_ALERTS_MAX) out({ ok: false, error: 'full', waiting }, 1)
try {
  appendFileSync(file, fmt.formatPendingLine({ at: new Date().toISOString(), text, origin }), { mode: 0o600 })
} catch (err) {
  out({ ok: false, error: `write failed: ${err instanceof Error ? err.code ?? err.message : String(err)}` }, 1)
}

// Is the dashboard (the sweep that delivers) running? Any HTTP answer on its port says yes.
let port = Number(process.env.WEB_PORT)
if (!port) {
  try {
    const m = /^\s*WEB_PORT=["']?(\d+)/m.exec(readFileSync(join(root, '.env'), 'utf-8'))
    port = m ? Number(m[1]) : 3420
  } catch { port = 3420 }
}
let dashboard = 'down'
try {
  await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1500) })
  dashboard = 'up'
} catch { /* no answer */ }
out({ ok: true, waiting: waiting + 1, dashboard }, 0)
