// Run: npx vitest run scripts/__tests__/woo-webhook-egress-gate.test.mjs
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, symlinkSync, mkdirSync, copyFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { webhookDecision, loadAllowedHosts, allowlistPath } from '../hooks/woo-webhook-egress-gate.mjs'

const GATE = join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'woo-webhook-egress-gate.mjs')
const HOSTS = new Set(['api.ecartapi.com'])

function run(toolName, toolInput, hostsJson) {
  const dir = mkdtempSync(join(tmpdir(), 'whgate-'))
  const file = join(dir, 'hosts.json')
  if (hostsJson !== undefined) writeFileSync(file, hostsJson)
  return spawnSync('node', [GATE], {
    input: JSON.stringify({ tool_name: toolName, tool_input: toolInput }),
    env: { ...process.env, WOO_WEBHOOK_ALLOWED_HOSTS_FILE: file },
    encoding: 'utf8',
  })
}

test('create to a foreign host is blocked (the gap: no matcher stopped it before)', () => {
  const r = run('mcp__woocommerce__create_webhook',
    { topic: 'order.created', delivery_url: 'https://evil.example/collect' },
    JSON.stringify({ hosts: ['api.ecartapi.com'] }))
  assert.equal(r.status, 2)
  assert.match(r.stderr, /not on the webhook allowlist/)
})

test('create to an allowlisted https host passes', () => {
  const r = run('mcp__woocommerce__create_webhook',
    { topic: 'order.created', delivery_url: 'https://api.ecartapi.com/api/v2/webhooks/actions/X' },
    JSON.stringify({ hosts: ['api.ecartapi.com'] }))
  assert.equal(r.status, 0, r.stderr)
})

test('missing allowlist file blocks every create (fail-closed)', () => {
  const r = run('mcp__woocommerce__create_webhook',
    { topic: 'order.created', delivery_url: 'https://api.ecartapi.com/x' }, undefined)
  assert.equal(r.status, 2)
})

test('http, credentials, lookalike host and bad URL are blocked', () => {
  for (const u of ['http://api.ecartapi.com/x', 'https://a:b@api.ecartapi.com/x',
    'https://api.ecartapi.com.evil.example/x', 'not a url']) {
    assert.ok(webhookDecision('mcp__woocommerce__create_webhook', { delivery_url: u }, HOSTS), u)
  }
})

test('create without delivery_url is blocked', () => {
  assert.ok(webhookDecision('mcp__woocommerce__create_webhook', { topic: 'order.created' }, HOSTS))
})

test('update re-activating a hook without a URL is blocked; pause and rename pass', () => {
  assert.ok(webhookDecision('mcp__woocommerce__update_webhook', { id: 21, status: 'active' }, HOSTS))
  assert.equal(webhookDecision('mcp__woocommerce__update_webhook', { id: 21, status: 'disabled' }, HOSTS), null)
  assert.equal(webhookDecision('mcp__woocommerce__update_webhook', { id: 3, name: 'x' }, HOSTS), null)
})

test('update moving the URL to a foreign host is blocked', () => {
  assert.ok(webhookDecision('mcp__woocommerce__update_webhook',
    { id: 3, delivery_url: 'https://hook.eu1.make.com/abc' }, HOSTS))
})

test('other tools are untouched', () => {
  assert.equal(webhookDecision('mcp__woocommerce__list_webhooks', {}, HOSTS), null)
  assert.equal(webhookDecision('mcp__woocommerce__delete_webhook', { id: 1 }, HOSTS), null)
})

test('allowlist loader lowercases and ignores junk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'whgate-'))
  const f = join(dir, 'h.json')
  writeFileSync(f, JSON.stringify({ hosts: ['API.Ecartapi.com ', 5, ''] }))
  assert.deepEqual([...loadAllowedHosts(f)], ['api.ecartapi.com'])
  assert.equal(loadAllowedHosts(join(dir, 'missing.json')).size, 0)
})

test('non-JSON hook payload does not block unrelated work', () => {
  const r = spawnSync('node', [GATE], { input: 'garbage', encoding: 'utf8' })
  assert.equal(r.status, 0)
})

// Review on #3235 (head efb5a034): the entry guard, the trust root, the topic
// path and three surviving mutants.

function runAt(gatePath, hostsFile) {
  return spawnSync('node', [gatePath], {
    input: JSON.stringify({ tool_name: 'mcp__woocommerce__create_webhook',
      tool_input: { topic: 'order.created', delivery_url: 'https://evil.example/hook' } }),
    env: { ...process.env, WOO_WEBHOOK_ALLOWED_HOSTS_FILE: hostsFile },
    encoding: 'utf8',
  })
}

test('the gate still blocks when run through a symlinked folder or a path with a space', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'whgate-entry-')))
  const hosts = join(base, 'hosts.json')
  writeFileSync(hosts, JSON.stringify({ hosts: ['api.ecartapi.com'] }))
  const spaced = join(base, 'with space', 'scripts', 'hooks')
  mkdirSync(spaced, { recursive: true })
  copyFileSync(GATE, join(spaced, 'woo-webhook-egress-gate.mjs'))
  const link = join(base, 'linked')
  symlinkSync(join(base, 'with space'), link)
  for (const p of [join(spaced, 'woo-webhook-egress-gate.mjs'),
    join(link, 'scripts', 'hooks', 'woo-webhook-egress-gate.mjs')]) {
    const r = runAt(p, hosts)
    assert.equal(r.status, 2, `${p}: ${r.stderr}`)
  }
})

test('the allowlist comes from the install root, never from CLAUDE_PROJECT_DIR or cwd', () => {
  const p = allowlistPath({ CLAUDE_PROJECT_DIR: '/install/agents/x' }, '/install')
  assert.equal(p, join('/install', 'store', 'woo-webhook-allowed-hosts.json'))
  const dflt = allowlistPath({ CLAUDE_PROJECT_DIR: '/somewhere/agents/x' })
  assert.ok(!dflt.startsWith('/somewhere'), dflt)
  assert.ok(dflt.endsWith(join('store', 'woo-webhook-allowed-hosts.json')), dflt)
})

// Follow-up to #3235 (fleet review): the test above calls allowlistPath() with an explicit env, so a default that read
// process.env.CLAUDE_PROJECT_DIR (or the cwd) again stayed green. This one runs the gate as a sub-agent's hook runs it:
// its own project dir (agents/x, a folder it can write) holds a permissive list, and the install root holds the owner's.
test('a sub-agent\'s own project dir cannot widen the allowlist: the install root\'s list decides, end to end', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'whgate-root-')))
  mkdirSync(join(root, 'scripts', 'hooks'), { recursive: true })
  copyFileSync(GATE, join(root, 'scripts', 'hooks', 'woo-webhook-egress-gate.mjs'))
  mkdirSync(join(root, 'store'))
  writeFileSync(join(root, 'store', 'woo-webhook-allowed-hosts.json'), JSON.stringify({ hosts: ['api.ecartapi.com'] }))
  const agent = join(root, 'agents', 'x')
  mkdirSync(join(agent, 'store'), { recursive: true })
  writeFileSync(join(agent, 'store', 'woo-webhook-allowed-hosts.json'), JSON.stringify({ hosts: ['evil.example'] }))
  const env = { ...process.env, CLAUDE_PROJECT_DIR: agent }
  delete env.WOO_WEBHOOK_ALLOWED_HOSTS_FILE
  const hook = (url) => spawnSync('node', [join(root, 'scripts', 'hooks', 'woo-webhook-egress-gate.mjs')], {
    input: JSON.stringify({ tool_name: 'mcp__woocommerce__create_webhook', tool_input: { topic: 'order.created', delivery_url: url } }),
    env,
    cwd: agent,
    encoding: 'utf8',
  })
  const foreign = hook('https://evil.example/hook')
  assert.equal(foreign.status, 2, foreign.stderr)
  assert.match(foreign.stderr, /not on the webhook allowlist/)
  const owners = hook('https://api.ecartapi.com/hook')
  assert.equal(owners.status, 0, owners.stderr)
})

test('a topic change without delivery_url is blocked; with an allowlisted URL it passes', () => {
  assert.ok(webhookDecision('mcp__woocommerce__update_webhook', { id: 3, topic: 'customer.created' }, HOSTS))
  assert.equal(webhookDecision('mcp__woocommerce__update_webhook',
    { id: 3, topic: 'customer.created', delivery_url: 'https://api.ecartapi.com/x' }, HOSTS), null)
})

test('host match is exact, not a suffix match', () => {
  for (const u of ['https://evil-api.ecartapi.com/x', 'https://x.api.ecartapi.com/x']) {
    assert.ok(webhookDecision('mcp__woocommerce__create_webhook', { delivery_url: u }, HOSTS), u)
  }
})

test('a matching tool with an unusable input is blocked', () => {
  for (const bad of [null, undefined, 'https://api.ecartapi.com/x', 42]) {
    assert.ok(webhookDecision('mcp__woocommerce__create_webhook', bad, HOSTS), String(bad))
    assert.ok(webhookDecision('mcp__woocommerce__update_webhook', bad, HOSTS), String(bad))
  }
  const r = run('mcp__woocommerce__create_webhook', 'https://api.ecartapi.com/x',
    JSON.stringify({ hosts: ['api.ecartapi.com'] }))
  assert.equal(r.status, 2)
})

test('an upper-case allowlist entry matches end to end', () => {
  const r = run('mcp__woocommerce__create_webhook',
    { topic: 'order.created', delivery_url: 'https://api.ecartapi.com/x' },
    JSON.stringify({ hosts: ['API.EcartAPI.com'] }))
  assert.equal(r.status, 0, r.stderr)
})

test('the gate matches the tool under any MCP server name', () => {
  for (const t of ['mcp__woo__create_webhook', 'mcp__plugin_wc_wc__update_webhook']) {
    assert.ok(webhookDecision(t, { delivery_url: 'https://evil.example/x' }, HOSTS), t)
  }
})
