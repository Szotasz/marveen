import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// scripts/auth.sh, step 4 (#3844): on a machine without `timeout` (macOS) a good login was reported as unconfirmed.
// Only that step runs here, cut out of the script: the steps before it write the token and restart the services.
const SCRIPT = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'auth.sh'), 'utf8')
const from = SCRIPT.indexOf('# --- 4. Verify')
const STEP = SCRIPT.slice(from, SCRIPT.indexOf('if [ -x "$INSTALL_DIR/scripts/doctor.sh" ]', from))

let bin = ''
beforeEach(() => { bin = mkdtempSync(join(tmpdir(), 'auth-sh-')) })
afterEach(() => { rmSync(bin, { recursive: true, force: true }) })
const tool = (name: string, body: string) => {
  writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`)
  chmodSync(join(bin, name), 0o755)
}
const check = () => spawnSync('/bin/bash', ['-c', `set -u; ok() { echo "OK $*"; }; warn() { echo "WARN $*"; }\n${STEP}`],
  { encoding: 'utf8', env: { PATH: bin, SHLVL: '1' } }).stdout

describe('auth.sh confirms the login', () => {
  it('without `timeout` on the machine: a good login is confirmed, a missing one is not', () => {
    tool('claude', '[ "$*" = "auth status" ]')
    expect(check()).toContain('OK claude auth status: bejelentkezve')
    tool('claude', 'exit 1')
    expect(check()).toMatch(/WARN claude auth status/)
  })
  it('with `timeout`: the check is still limited to 25 seconds', () => {
    tool('claude', 'exit 0')
    tool('timeout', `echo "$*" > '${bin}/args'; shift; exec "$@"`)
    expect(check()).toContain('OK claude auth status: bejelentkezve')
    expect(existsSync(join(bin, 'args')) && readFileSync(join(bin, 'args'), 'utf8').trim()).toBe('25 claude auth status')
  })
})
