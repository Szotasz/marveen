#!/usr/bin/env node
// MAINAUTH1107 (APIKULCSINDITAS1004 A): the main agent's credential for THIS launch, decided and applied by
// src/web/main-auth.ts (dist). Called by scripts/channels.sh at boot and by scripts/channel-watchdog.sh /
// scripts/stuck-modal-guard.sh right before their respawn-pane; the dashboard's own respawns call the module
// directly. Writes store/.channels-pane-auth, store/.channels-pane-auth-post, the stamp (+ ledger) and
// store/.main-auth-launched.
//
// Usage: main-agent-auth.mjs <config-dir mode> <config dir>
//   the mode and dir exactly as scripts/main-agent-isolated-config.mjs printed them (explicit|rotated|token|isolated,
//   or empty for the shared root).
//
// Output contract, on fd 3 (callers pass MARVEEN_CONTRACT_FD=3 and redirect `3>&1 2>>log 1>&2`, as for main-agent-isolated-config.mjs, so a log
// line the dist modules print can never reach the contract), ONE line:
//   main-auth<TAB><configured><TAB><effective><TAB><conflict or -><TAB><failed steps comma-joined, or ->
// One special line (VAULTUNREAD1107): api mode with an unreadable vault writes NOTHING and says
//   main-auth<TAB>api<TAB>kept<TAB>vault-unreadable<TAB>-
// so the caller keeps the previous decision's files and alerts, instead of mistaking it for a missing dist.
// SUBMARKER1217: with a subscription marker (<install>/.env.sub-required) the effective value is 'marked' when the
// pane runs on the marker's token. A marked launch that must not start writes NOTHING and says
//   main-auth<TAB><shared|api><TAB>stopped<TAB><reason><TAB>-
// (reason: marker-unreadable, marker-token, marker-api-mode, marker-own-login, marker-custom-provider,
// marker-base-url, marker-settings-credential, marker-stored-login or marker-write-failed); every caller then refuses to start the pane. A caller that sees a marker
// but no 'marked' line (no node, no dist, an older dist) refuses too (marker-undecided): the marker never falls back.
// A stop is announced once to the owner (notifySecurityEvent); repeated stops with the same reason and detail stay quiet
// until a launch is not stopped.
// Nothing at all when the dist modules cannot load: the caller then keeps its own fallback. Never a credential value.

import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeSync } from 'node:fs'

// The vault and logger modules must stay quiet and must not migrate the vault key here (vault-resolve.mjs:44-53).
process.env.LOG_LEVEL = 'silent'
process.env.MARVEEN_VAULT_NO_KEYCHAIN_MIGRATION = '1'

const __dirname = dirname(fileURLToPath(import.meta.url))
const projectRoot = join(__dirname, '..')

// AUTHFD3-1125: fd 3 only when the caller says so with MARVEEN_CONTRACT_FD=3 (the callers above do), else stdout. Not
// "does fd 3 exist": in a hand-run on macOS fd 3 is libuv's own pipe and a write there fails with ENXIO (the same fix
// as main-agent-isolated-config.mjs, #3143, and main-agent-custom-provider.mjs, #3138).
const CONTRACT_FD = process.env.MARVEEN_CONTRACT_FD === '3' ? 3 : 1

let mod
try {
  mod = await import(join(projectRoot, 'dist', 'web', 'main-auth.js'))
} catch (e) {
  process.stderr.write(`main-agent-auth: dist module load failed (${e && e.message}) -- the caller keeps its fallback\n`)
  process.exit(0)
}

const [cfgMode = '', cfgDirArg = ''] = process.argv.slice(2)
const kind = mod.cfgKindFromHelperMode(cfgMode)
const cfgDir = kind === 'shared' ? null : (cfgDirArg || null)
try {
  const { decision, result } = mod.prepareMainAuth(kind, cfgDir)
  writeSync(CONTRACT_FD, ['main-auth', decision.configured, decision.effective, decision.conflict ?? '-', result.failed.length ? result.failed.join(',') : '-'].join('\t') + '\n')
} catch (e) {
  if (e && e.code === 'marked-stop') {
    writeSync(CONTRACT_FD, ['main-auth', e.configured === 'api' ? 'api' : 'shared', 'stopped', String(e.reason), '-'].join('\t') + '\n')
    process.stderr.write(`main-agent-auth: subscription marker: launch stopped (${e.reason})\n`)
    if (typeof mod.announceMarkedStop === 'function') {
      const reported = new Set()
      const report = (err) => { if (reported.has(err)) return; reported.add(err); process.stderr.write(`main-agent-auth: owner notice failed (${err && err.message})\n`) }
      let sent = null
      try {
        mod.announceMarkedStop(e.reason, e.detail ?? '', {
          where: 'launch',
          notify: (t) => { sent = (async () => (typeof mod.defaultMarkedStopNotifier === 'function' ? mod.defaultMarkedStopNotifier(t) : undefined))(); return sent },
          onError: report,
        })
        if (sent) {
          const n = Number(process.env.MARVEEN_MAIN_AUTH_NOTICE_TIMEOUT_MS)
          const cap = Number.isFinite(n) && n >= 1 && n <= 2147483647 ? n : 8000
          let timer
          const won = await Promise.race([
            sent.then(() => 'done', (err) => { report(err); return 'done' }),
            new Promise((res) => { timer = setTimeout(() => res('timeout'), cap) }),
          ])
          clearTimeout(timer)
          if (won === 'timeout') process.stderr.write(`main-agent-auth: owner notice timed out after ${cap} ms\n`)
        }
      } catch (err) {
        report(err)
      }
    }
    process.exit(0)
  }
  if (e && e.code === 'vault-unreadable') {
    writeSync(CONTRACT_FD, ['main-auth', 'api', 'kept', 'vault-unreadable', '-'].join('\t') + '\n')
    process.stderr.write(`main-agent-auth: ${e.message}\n`)
    process.exit(0)
  }
  process.stderr.write(`main-agent-auth: apply failed (${e && e.message}) -- the caller keeps its fallback\n`)
  process.exit(0)
}
