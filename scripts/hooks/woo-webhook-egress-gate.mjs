#!/usr/bin/env node
// PreToolUse hook: a WooCommerce webhook is a standing data export, so its
// delivery URL goes through a host allowlist.
//
// Why (2026-11-30, napi-hibakereses, Monday angle "kimeno kapuk"): every
// mail-, chat- and share-shaped tool sits behind a PreToolUse gate, but
// mcp__woocommerce__create_webhook and mcp__woocommerce__update_webhook matched
// none. One call with delivery_url set to a foreign host makes the shop POST
// every new order (name, address, email, phone) there from then on, with no
// further tool call to catch. That is a larger leak than one wrong email, and
// it outlives the session that made it.
//
// Rules:
// - create_webhook: delivery_url must be https and its host must be listed in
//   the allowlist file. Missing or unreadable allowlist = nothing is allowed
//   (fail-closed, the same stance as the recipient ledger).
// - update_webhook with delivery_url: the same check on the new URL.
// - update_webhook with status "active" and no delivery_url: blocked. The gate
//   cannot see the stored URL, and re-enabling an old disabled hook (for
//   example a retired automation endpoint) is exactly the path to stop.
// - Other updates (rename, topic, pause, disable) pass: they export nothing new.
// - A broken hook payload (stdin not JSON) exits 0, so a broken gate does not
//   stop unrelated tools; a matching tool with an unusable input is blocked.
//
// - update_webhook changing the topic without delivery_url: blocked. A topic
//   change makes an already-active hook (whose stored URL predates this gate)
//   send a new data class, e.g. customer.created; the URL must be restated.
//
// Allowlist: $WOO_WEBHOOK_ALLOWED_HOSTS_FILE, default
// <install root>/store/woo-webhook-allowed-hosts.json, shape {"hosts": ["api.example.com"]}.
// The install root comes from this script's own location, NOT from
// CLAUDE_PROJECT_DIR or cwd: a sub-agent's project dir is agents/<name>, a folder
// it can write, so reading the list from there would let it whitelist any host
// with one file write (review on #3235). The file itself is on the db-write-gate
// sub-agent protected list, since it is this gate's root of trust.
// Exact host match, lowercase; no wildcard on purpose.

import { readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const TOOL_RE = /__(create|update)_webhook$/
const INSTALL_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

export function allowlistPath(env = process.env, root = INSTALL_ROOT) {
  if (env.WOO_WEBHOOK_ALLOWED_HOSTS_FILE) return env.WOO_WEBHOOK_ALLOWED_HOSTS_FILE
  return join(root, 'store', 'woo-webhook-allowed-hosts.json')
}

export function loadAllowedHosts(path) {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'))
    const hosts = Array.isArray(data?.hosts) ? data.hosts : []
    return new Set(hosts.filter((h) => typeof h === 'string' && h).map((h) => h.trim().toLowerCase()))
  } catch {
    return new Set()
  }
}

function urlProblem(raw, hosts) {
  let u
  try {
    u = new URL(String(raw))
  } catch {
    return `delivery_url is not a valid URL: ${JSON.stringify(raw)}`
  }
  if (u.protocol !== 'https:') return `delivery_url must be https, got ${u.protocol}`
  if (u.username || u.password) return 'delivery_url carries credentials'
  const host = u.hostname.toLowerCase()
  if (!hosts.has(host)) return `host ${host} is not on the webhook allowlist`
  return null
}

// Returns null when the call may run, or a reason string when it must stop.
export function webhookDecision(toolName, input, hosts) {
  const m = TOOL_RE.exec(String(toolName ?? ''))
  if (!m) return null
  const i = input && typeof input === 'object' ? input : null
  if (!i) return 'webhook call without a usable input'
  const has = (k) => i[k] !== undefined && i[k] !== null && i[k] !== ''
  if (m[1] === 'create') {
    if (!has('delivery_url')) return 'create_webhook without delivery_url'
    return urlProblem(i.delivery_url, hosts)
  }
  if (has('delivery_url')) return urlProblem(i.delivery_url, hosts)
  if (String(i.status ?? '').toLowerCase() === 'active') {
    return 'update_webhook status=active without delivery_url: the stored URL cannot be checked here'
  }
  if (has('topic')) {
    return 'update_webhook topic change without delivery_url: the stored URL cannot be checked here'
  }
  return null
}

function main() {
  let payload
  try {
    payload = JSON.parse(readFileSync(0, 'utf8'))
  } catch {
    process.exit(0)
  }
  const path = allowlistPath()
  const reason = webhookDecision(payload?.tool_name, payload?.tool_input, loadAllowedHosts(path))
  if (!reason) process.exit(0)
  process.stderr.write(
    `woo-webhook-egress-gate: BLOCKED (${reason}). A webhook sends every matching shop event ` +
      `(customer name, address, email, phone) to its URL until someone removes it. ` +
      `Add the host to ${path} only with the owner's approval, then retry.\n`,
  )
  process.exit(2)
}

// The entry guard compares real paths: import.meta.url is resolved and
// URL-encoded, argv[1] is raw, so a plain string compare never matched under a
// symlink (/tmp on macOS) or a path with a space, main() never ran and every
// call passed (review on #3235). Same pattern as egress-gate.mjs.
export function isInvokedDirectly(argv1 = process.argv[1]) {
  try {
    const self = realpathSync(fileURLToPath(import.meta.url))
    const entry = argv1 ? realpathSync(argv1) : ''
    return self === entry
  } catch {
    return false
  }
}

if (isInvokedDirectly()) {
  // HOOKVERDICT1202: the main branch ran. The launcher lets an exit 0 through only with this mark. Loaded here, not
  // statically: a missing helper leaves no mark (the launcher then denies), it never breaks the gate itself.
  try { (await import('./gate-verdict.mjs')).markGateEntered() } catch { /* no helper, no mark */ }
  main()
}
