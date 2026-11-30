// Run: npx vitest run scripts/__tests__/woo-webhook-egress-gate.test.mjs
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { webhookDecision, loadAllowedHosts } from '../hooks/woo-webhook-egress-gate.mjs'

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
