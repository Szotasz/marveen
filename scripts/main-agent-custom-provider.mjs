#!/usr/bin/env node
// Resolve the MAIN channels-agent's custom provider and print the shell env
// prefix for channels.sh to inject into the tmux launch command.
//
// Output contract (consumed by scripts/channels.sh):
//   Exit 0, empty stdout  -- no customProvider is set; channels.sh carries on
//                            with standard Claude/OAuth auth. Legitimate no-op.
//   Exit 0, non-empty     -- provider fully resolved; channels.sh injects the
//                            printed env prefix into the tmux new-session call.
//   Exit 1, empty stdout  -- customProvider IS set but cannot be used (missing
//                            definition, missing vault key, invalid baseUrl …).
//                            channels.sh treats this as a hard error and aborts
//                            so the main agent does NOT silently fall back to a
//                            wrong backend.
//
// Side effect: for x-api-key providers the API key is pre-stamped into the
// config dir's .claude.json (stampCustomApiKeyApproval) so the "Detected a
// custom API key" TUI approval dialog never blocks --channels startup.
//
// Usage: node scripts/main-agent-custom-provider.mjs [claude-config-dir]
//   claude-config-dir: optional path to an isolated CLAUDE_CONFIG_DIR
//     (the stamped approval lands there instead of ~/.claude.json)
//
// NOTE (MEDIUM-5): RESOLVED on the rebase, by the base, not by this script. The original note
// said the credential is emitted as a shell export in the tmux new-session command string, and
// framed that as "the same exposure as the existing CFG_ENV / CLAUDE_CODE_OAUTH_TOKEN export in
// channels.sh". That framing was measurably wrong even then: the OAuth export deliberately used
// `$(cat file)` so the VALUE never reached argv, and the comment above it says so. Since #1478 the
// fleet passes every provider key that way, so this helper does too: the key goes to a 0600 file
// and only the `$(cat ...)` reference is interpolated. What remains true is that the file is
// readable by any process running as the same OS user -- the same class as the OAuth token file.

import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { existsSync, readFileSync, writeFileSync, renameSync, writeSync } from 'node:fs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const projectRoot = join(__dirname, '..')

// CUSTPROVFD3-1125: THE PREFIX DOES NOT TRAVEL ON STDOUT, as main-agent-isolated-config.mjs's contract does not. The
// callers put it verbatim into the launch command (channels.sh, the dashboard's respawns, channel-watchdog.sh,
// stuck-modal-guard.sh), and the dist modules imported below may log to fd 1 (pino writes from its own handle, a
// worker thread with pino-pretty: patching process.stdout.write does not catch it). One such line would become part
// of the command a shell runs. So the callers hand a THIRD descriptor (`3>&1 2>>log 1>&2`) and send fd 1 and 2 to the
// failures log, and say so with MARVEEN_CONTRACT_FD=3 (the one name of the three helpers, AUTHFD3-1125). Without that (a
// manual run) the prefix goes to stdout.
// The env marker, not "fd 3 exists": Node's own event loop takes the lowest free descriptor at start, and on macOS
// fd 3 of a manual run is libuv's internal pipe (a FIFO, so not even its type tells it apart); a write there fails
// with ENXIO (measured 2026-11-25). A marker with no usable fd 3 makes the write throw: exit 1, and every caller
// treats that as configured-but-broken (no launch on the wrong backend).
// MARVEEN_PREFIX_FD is the name #3138 shipped. It is still read for the update window: a dashboard that was built
// before the rename and not yet restarted sends it (runCustomProviderHelper). No caller in this tree sends it.
const CONTRACT_FD = process.env.MARVEEN_CONTRACT_FD === '3' || process.env.MARVEEN_PREFIX_FD === '3' ? 3 : 1

// Top-level imports are guarded so a stale or partially-built dist never turns
// into an unconditional channel abort. If any module fails to load and no
// customProvider is configured, the pre-customProvider behavior (standard
// Claude/OAuth backend) is the correct fallback: exit 0, empty stdout.
let MAIN_AGENT_ID, readAgentCustomProvider, readAgentModel, readAgentCustomProviderContextTokens, loadCustomProvider, getSecret, launchSecretRef
try {
  ;({ MAIN_AGENT_ID } = await import(join(projectRoot, 'dist', 'config.js')))
  ;({ readAgentCustomProvider, readAgentModel, readAgentCustomProviderContextTokens } = await import(
    join(projectRoot, 'dist', 'web', 'agent-config.js')
  ))
  ;({ loadCustomProvider } = await import(
    join(projectRoot, 'dist', 'web', 'custom-providers.js')
  ))
  ;({ getSecret } = await import(join(projectRoot, 'dist', 'web', 'vault.js')))
  // LATENSKULCSARGV920 (#1478): a kulcs nem a parancs-sztringben utazik, hanem 0600-as fajlbol
  // olvassa a beinditott shell. A MECHANIZMUS EGY HELYEN all (agent-process.js), nem masolva ide:
  // ket implementacio elobb-utobb szetcsuszna, es a titok-kezelesnel a szetcsuszas az, ami fajni fog.
  // Ez a modul ugyanabba a vedett import-blokkba kerult, tehat egy csonka dist itt is a
  // "standard backend" fallbackot adja, nem osszeomlast.
  ;({ launchSecretRef } = await import(join(projectRoot, 'dist', 'web', 'agent-process.js')))
} catch (e) {
  process.stderr.write(
    `main-agent-custom-provider: dist module load failed (${e.message}) -- skipping customProvider check, using standard backend\n`,
  )
  process.exit(0)
}

// POSIX single-quote-escape: wraps the value in single quotes and escapes any
// embedded single-quotes via the '"'"' sequence. Safe against ALL shell
// metacharacters (" $ ` \ newline etc.) in the tmux new-session command string.
const sq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'"

// Hard-error helper: write to stderr, exit 1 so channels.sh aborts instead of
// silently falling back to the wrong (standard Claude/OAuth) backend.
const fatal = (msg) => {
  process.stderr.write(`main-agent-custom-provider: ${msg}\n`)
  process.exit(1)
}

const customProviderId = readAgentCustomProvider(MAIN_AGENT_ID)
// Legitimate no-op: no customProvider configured -> standard Claude/OAuth path.
if (!customProviderId) process.exit(0)

// From here on: customProvider IS configured, so any failure is a hard error.

const def = loadCustomProvider(customProviderId)
if (!def) {
  fatal(`provider "${customProviderId}" not found in store -- add it in Settings > Providers`)
}

const baseUrl = (def.baseUrl ?? '').trim()
if (!baseUrl) {
  fatal(`provider "${customProviderId}" has no usable baseUrl -- edit it in Settings > Providers`)
}
if (def.addressIssue === 'extra') {
  process.stderr.write(
    `main-agent-custom-provider: the saved baseUrl of provider "${customProviderId}" holds more than an address; the address alone is used -- save it again in Settings > Providers\n`,
  )
}

// readAgentModel falls back to DISTRIBUTION_DEFAULT_AGENT_MODEL, so the
// result is almost always non-empty. Guard defensively in case a future code
// change removes that fallback.
const model = (readAgentModel(MAIN_AGENT_ID) ?? '').trim()
if (!model) {
  fatal(`no model configured for main agent with customProvider "${customProviderId}" -- set a model via the dashboard`)
}

// Resolve auth credential from the vault.
let headerExport = ''      // exports the active auth credential
let unsetConflict = ''     // unsets the OTHER auth env so exactly one is active
let apiKeyForStamp = null

if (def.authHeader === 'none') {
  // Ollama-style: no real credential, use the sentinel token.
  // Unset any inherited ANTHROPIC_API_KEY so it does not override the
  // sentinel (Claude CLI prefers ANTHROPIC_API_KEY over ANTHROPIC_AUTH_TOKEN).
  headerExport = 'export ANTHROPIC_AUTH_TOKEN=ollama && '
  unsetConflict = 'unset ANTHROPIC_API_KEY && '
} else {
  const key = (getSecret(def.vaultKey ?? '') ?? '').trim()
  if (!key) {
    fatal(`vault key "${def.vaultKey}" missing for provider "${customProviderId}" -- add it in the Vault tab`)
  }
  // A kulcs FAJLBA kerul, es a parancsba csak a hivatkozas (`"$(cat '/ut')"`). A fejlec-komment
  // MEDIUM-5 pontja ezzel targytalanna valt: a `ps`/`/proc` sorban mar nem all a kulcs.
  // Az `apiKeyForStamp` SZANDEKOSAN a nyers kulcs marad: az a `.claude.json`-be irodik (a CLI az
  // utolso 20 karakteret tarolja), nem a parancsba -- mas ut, mas szabaly.
  // A VEDETT IMPORT-BLOKK A MODUL HIANYAT FOGJA, NEM AZ EXPORTET (Samu merese a #1369 rebase
  // review-jan). Egy REGI dist, amiben az `agent-process.js` LETEZIK, de meg nincs benne a
  // `launchSecretRef`, hiba nelkul `undefined`-et ad, es a lenti hivas TypeError-ral halna meg:
  // exit 1, stack trace a stderr-en, ures stdout. A channels.sh a nem-nulla kodra MEGSZAKITJA a
  // fo agens inditasat, tehat a tunet egy ertelmezhetetlen osszeomlas lenne egy elavult dist miatt.
  //
  // ES A HELYES KIMENET ITT NEM A "standard backend" FALLBACK: az pont az a csendes rossz-backend,
  // ami ellen a szerzo abort-aga keszult. Kimondott abort kell, ami megmondja a TEENDOT.
  if (typeof launchSecretRef !== 'function') {
    fatal('dist older than this helper (no launchSecretRef export) -- run `npm run build`')
  }
  const keyRef = launchSecretRef(`${MAIN_AGENT_ID}.${def.vaultKey}`, key)
  if (def.authHeader === 'x-api-key') {
    headerExport = `export ANTHROPIC_API_KEY=${keyRef} && `
    unsetConflict = 'unset ANTHROPIC_AUTH_TOKEN && '
    apiKeyForStamp = key
  } else {
    // Bearer
    headerExport = `export ANTHROPIC_AUTH_TOKEN=${keyRef} && `
    unsetConflict = 'unset ANTHROPIC_API_KEY && '
  }
}

// Pre-stamp x-api-key approval into .claude.json so the TUI approval gate
// never fires at startup in --channels mode.
//
// Inlined here (not via agent-process.stampCustomApiKeyApproval) to avoid
// pino/SonicBoom writing a JSON log line to fd1 (stdout) in production mode.
// This script's stdout is a machine-readable shell env prefix captured by
// channels.sh -- any extra byte there corrupts the CUSTOM_PROVIDER_ENV var
// and breaks the tmux launch silently. All writes go to stderr or files only.
const claudeConfigDir = process.argv[2] || ''
const dotClaudePath = claudeConfigDir
  ? join(claudeConfigDir, '.claude.json')
  : join(homedir(), '.claude.json')

if (apiKeyForStamp) {
  const suffix = apiKeyForStamp.trim().slice(-20)
  if (suffix) {
    try {
      let data = {}
      if (existsSync(dotClaudePath)) {
        try { data = JSON.parse(readFileSync(dotClaudePath, 'utf-8')) } catch {}
      }
      const responses =
        data.customApiKeyResponses &&
        typeof data.customApiKeyResponses === 'object' &&
        !Array.isArray(data.customApiKeyResponses)
          ? data.customApiKeyResponses
          : {}
      const approved = Array.isArray(responses.approved) ? responses.approved : []
      if (!approved.includes(suffix)) {
        data.customApiKeyResponses = { ...responses, approved: [...approved, suffix] }
        const tmp = dotClaudePath + '.tmp-' + process.pid
        writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
        renameSync(tmp, dotClaudePath)
      }
    } catch (e) {
      process.stderr.write(
        `main-agent-custom-provider: stamp failed (${e.message}) -- the TUI may show an approval dialog\n`,
      )
    }
  }
}

// Output the env prefix:
//   1. Unset the inherited fleet OAuth token FIRST. The tmux server carries it
//      in the global env; every new session inherits it. Two credentials on one
//      launch is ambiguous (a custom endpoint got the fleet token -> 401). The
//      precedence itself is the docs' one: ANTHROPIC_API_KEY outranks the OAuth
//      token (measured 2026-11-07, CLI 2.1.319, APIKEYSCOPE1107).
//   2. Export baseUrl, auth credential, model. ANTHROPIC_MODEL is authoritative
//      for non-Claude model ids: the TUI validates --model against the Anthropic
//      catalog and silently falls back for unknown values, but ANTHROPIC_MODEL
//      bypasses that gate entirely.
//   3. Unset the conflicting auth var so exactly ONE auth mechanism is active.
// HOSTINGERROUTER1122: for a model Claude Code does not know it assumes a 1M context window (measured, CC 2.1.330);
// the config may name the real (or a capped) window, which Claude Code then also compacts against. Digits only, so
// the value is safe in the command string. An older dist without the reader simply passes no window.
const ctxTokens = typeof readAgentCustomProviderContextTokens === 'function' ? readAgentCustomProviderContextTokens(MAIN_AGENT_ID) : null
const ctxExport = Number.isSafeInteger(ctxTokens) && ctxTokens > 0 && /^\d+$/.test(String(ctxTokens))
  ? `export CLAUDE_CODE_MAX_CONTEXT_TOKENS=${ctxTokens} && `
  : ''
writeSync(
  CONTRACT_FD,
  `unset CLAUDE_CODE_OAUTH_TOKEN && export ANTHROPIC_BASE_URL=${sq(baseUrl)} && ${headerExport}${unsetConflict}export ANTHROPIC_MODEL=${sq(model)} && ${ctxExport}`,
)
