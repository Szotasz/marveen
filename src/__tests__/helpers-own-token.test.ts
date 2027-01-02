// AGENTTOKENS1104: the read helpers send the token file the agent's launch names (MARVEEN_TOKEN_FILE), and the shared
// store/.dashboard-token only when none is named. A named file that is missing or misnamed stops the helper: the shared
// token never goes out in its place. Each script runs as a copy in a throwaway root; the shell ones get a curl stub.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { execFile } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const REPO = process.cwd()
const ROOT = mkdtempSync(join(tmpdir(), 'helpers-own-token-'))
const SHARED = 'shared-token-value'
const OWN = 'own-token-value'
const ownFile = join(ROOT, 'agents', 'alfa', '.dashboard-token')
const misnamed = join(ROOT, 'agents', 'alfa', 'token.txt')
const curlLog = join(ROOT, 'curl.log')
const bin = join(ROOT, 'bin')

let api: Server
let base = ''
let sent: string[] = []

beforeAll(async () => {
  for (const d of ['scripts/lib', 'store', 'agents/alfa', 'bin', 'tmp']) mkdirSync(join(ROOT, d), { recursive: true })
  for (const f of ['agent-inbox.sh', 'agent-msg-get.sh', 'supabase-q.sh', 'supabase-logs.py', 'approval-consume.py', 'lib/curl-tok.sh']) {
    copyFileSync(join(REPO, 'scripts', f), join(ROOT, 'scripts', f))
  }
  writeFileSync(join(ROOT, 'store', '.dashboard-token'), SHARED + '\n')
  writeFileSync(ownFile, OWN + '\n')
  writeFileSync(misnamed, OWN + '\n')
  // Records the header it was given (a -K config or an @/dev/fd source) and answers an empty 401: only the token matters.
  writeFileSync(join(bin, 'curl'), [
    '#!/bin/bash',
    'prev=""',
    'for a in "$@"; do',
    `  case "$a" in @/dev/fd/*) cat "\${a#@}" >> "${curlLog}" ;; esac`,
    `  if [ "$prev" = -K ]; then if [ "$a" = - ]; then cat >> "${curlLog}"; else cat "$a" >> "${curlLog}"; fi; fi`,
    '  prev="$a"',
    'done',
    'printf 401',
  ].join('\n') + '\n')
  chmodSync(join(bin, 'curl'), 0o755)
  api = createServer((req, res) => {
    sent.push(String(req.headers.authorization))
    req.resume()
    req.on('end', () => { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{}') })
  })
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`
})
afterAll(async () => {
  await new Promise<void>((r) => api.close(() => r()))
  rmSync(ROOT, { recursive: true, force: true })
})
beforeEach(() => { sent = []; rmSync(curlLog, { force: true }) })

function run(cmd: string, args: string[], tokenFile?: string): Promise<{ code: number; out: string; tokens: string }> {
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH}`, HOME: ROOT, TMPDIR: join(ROOT, 'tmp'), APPROVALS_API: base, CLAW_DASHBOARD_ORIGIN: base,
  }
  if (tokenFile !== undefined) env.MARVEEN_TOKEN_FILE = tokenFile
  return new Promise((resolve) => {
    execFile(cmd, [join(ROOT, 'scripts', args[0]), ...args.slice(1)], { env, timeout: 20_000 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
      resolve({ code, out: stdout + stderr, tokens: sent.join('\n') + (existsSync(curlLog) ? readFileSync(curlLog, 'utf-8') : '') })
    })
  })
}

const HELPERS: [string, string, string[]][] = [
  ['agent-inbox.sh', 'bash', ['alfa']],
  ['agent-msg-get.sh', 'bash', ['42']],
  ['supabase-q.sh', 'sh', ['abcdefghijklmnopqrst', 'select 1']],
  ['supabase-logs.py', 'python3', ['abcdefghijklmnopqrst', 'select 1']],
  ['approval-consume.py', 'python3', ['--id', 'a1', '--content-hash', 'ab'.repeat(32), '--consumer', 't']],
]

describe.each(HELPERS)('%s: which dashboard token goes out', (script, cmd, args) => {
  it('no MARVEEN_TOKEN_FILE, or an empty one: the shared token, as before', async () => {
    for (const none of [undefined, '']) {
      const r = await run(cmd, [script, ...args], none)
      expect(r.tokens, r.out).toContain(`Bearer ${SHARED}`)
      expect(r.tokens).not.toContain(OWN)
    }
  })

  it("the agent's own file: only that token", async () => {
    const r = await run(cmd, [script, ...args], ownFile)
    expect(r.tokens, r.out).toContain(`Bearer ${OWN}`)
    expect(r.tokens).not.toContain(SHARED)
  })

  it('a named file that is missing or is not a .dashboard-token: nothing is sent, and the helper fails', async () => {
    for (const bad of [join(ROOT, 'agents', 'nobody', '.dashboard-token'), misnamed]) {
      const r = await run(cmd, [script, ...args], bad)
      expect(r.code, r.out).not.toBe(0)
      expect(r.tokens, bad).toBe('')
      expect(r.out).not.toContain(OWN)
    }
  })
})

it('approval-consume.py: an explicit --token-file still wins over the environment', async () => {
  const r = await run('python3', ['approval-consume.py', ...HELPERS[4][2], '--token-file', misnamed], join(ROOT, 'agents', 'nobody', '.dashboard-token'))
  expect(r.tokens, r.out).toContain(`Bearer ${OWN}`)
})
