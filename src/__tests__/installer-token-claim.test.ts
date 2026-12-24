import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// install-linux.sh (INSTAUTHSTATUS1223): after the token was typed in, `claude auth status` was taken as proof that it works.
// That command reports a login for a wrong token too. The live probe right after it is the check, so the token's branch
// claims nothing. The two real blocks run here with a stand-in for `claude`; no real call is made.
const LINUX = readFileSync(join(resolve(__dirname, '..', '..'), 'install-linux.sh'), 'utf-8')

function cut(from: string, to: string): string {
  const start = LINUX.indexOf(from)
  const end = LINUX.indexOf(to, start)
  expect(start).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  expect(LINUX.indexOf(from, start + 1)).toBe(-1)
  return LINUX.slice(start, end)
}
const TOKEN = cut('    if [ -n "$OAUTH_TOKEN_INPUT" ]; then\n', '\n  else\n    # Record that skipping was a CHOICE')
const VALUE = `sk-ant-oat01-${'x'.repeat(48)}`
const PROBE = cut('# Pre-flight headless probe', '# Ensure ~/.claude directory tree')

/** `claude auth status` always reports a login here, as it does for a wrong token; [works]: whether the live probe answers. */
function run(works: boolean): { out: string; calls: string } {
  const dir = mkdtempSync(join(tmpdir(), 'token-claim-'))
  try {
    writeFileSync(join(dir, 'claude'), `#!/bin/bash
echo "$*" >> '${dir}/calls'
[ "$1" = --print ] || exit 0
${works ? 'echo pong' : 'echo "Invalid bearer token"; exit 1'}
`)
    chmodSync(join(dir, 'claude'), 0o755)
    const script = [
      'set -e', "trap 'echo ERRTRAP; exit 99' ERR", 'DIM=; NC=; INSTALL_DIR=/nowhere',
      'ok() { echo "OK $*"; }; warn() { echo "WARN $*"; }',
      'remove_secret_export_from_rc() { :; }; ensure_secret_reader_in_rc() { :; }',
      `OAUTH_TOKEN_INPUT="${VALUE}"`, TOKEN, PROBE, 'echo END',
    ].join('\n')
    const r = spawnSync('/bin/bash', ['-c', script], { encoding: 'utf-8', env: { PATH: `${dir}:/usr/bin:/bin`, HOME: dir } })
    return { out: r.stdout + r.stderr, calls: existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf-8') : '' }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('install-linux.sh claims nothing about the token before the live probe', () => {
  it('a wrong token: no word of success, and the probe warns', () => {
    const r = run(false)
    expect(r.out).not.toMatch(/sikeres\b|elfogadva/)
    expect(r.out).not.toMatch(/^OK /m)
    expect(r.out).toContain('Hogy mukodik-e, azt a kovetkezo teszt mutatja meg.')
    expect(r.out).toContain('WARN Headless Claude Code probe SIKERTELEN')
    expect(r.calls).toBe('--print ping\n')
    expect(r.out + r.calls).not.toContain(VALUE)
    expect(r.out).toMatch(/END\n$/)
  })

  it('a working token: only the probe says so', () => {
    const r = run(true)
    expect(r.out.match(/^OK .*$/gm)).toEqual(["OK Az OPERATOR shelljebol futtathato a Claude Code (`claude --print` valaszolt)"])
    expect(r.out).not.toContain('WARN')
    expect(r.calls).toBe('--print ping\n')
  })
})
