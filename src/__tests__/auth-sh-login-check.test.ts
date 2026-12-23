import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// scripts/auth.sh (AUTHSHVERIFY1223): it used to end with `claude auth status`. That command only says whether the machine
// has some login, a wrong one included, and it never got the value typed in here. So a wrong new token beside another login
// was confirmed. The script now claims nothing about the value. The whole script runs here, in a throwaway install.
const AUTH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'auth.sh')
const VALUE = 'not-a-real-value-1223'

let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'auth-sh-'))
  for (const d of ['scripts', 'store', 'bin', 'home']) mkdirSync(join(root, d))
  copyFileSync(AUTH, join(root, 'scripts', 'auth.sh'))
  // Every command the script could reach outside this folder is a stand-in that writes down its arguments.
  for (const p of ['scripts/stop.sh', 'scripts/start.sh', 'scripts/doctor.sh', 'bin/claude', 'bin/launchctl', 'bin/systemctl']) {
    writeFileSync(join(root, p), `#!/bin/bash\necho "${p} $*" >> '${root}/calls'\n`)
    chmodSync(join(root, p), 0o755)
  }
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const run = (mode: string) => {
  const r = spawnSync('/bin/bash', [join(root, 'scripts', 'auth.sh')],
    { encoding: 'utf8', input: `${mode}\n${VALUE}\n`, env: { PATH: `${join(root, 'bin')}:/usr/bin:/bin`, HOME: join(root, 'home') } })
  return { status: r.status, out: r.stdout + r.stderr, calls: existsSync(join(root, 'calls')) ? readFileSync(join(root, 'calls'), 'utf8') : '' }
}

describe('auth.sh claims no more about the new value than it knows', () => {
  for (const [mode, name] of [['1', 'CLAUDE_CODE_OAUTH_TOKEN'], ['2', 'ANTHROPIC_API_KEY']]) {
    it(`${name}: another login on the machine does not confirm it`, () => {
      const r = run(mode)
      expect(r.status).toBe(0)
      expect(readFileSync(join(root, '.env'), 'utf8')).toBe(`${name}=${VALUE}\n`)
      expect(r.out).not.toMatch(/bejelentkezve/)
      expect(r.out).toContain('Az uj ertek elmentve, de az ervenyesseget ez a szkript nem ellenorzi.')
      // The services and the doctor still ran, and the value is in no output and on no command line.
      expect(r.calls).toMatch(/stop\.sh[\s\S]*start\.sh[\s\S]*doctor\.sh/)
      expect(r.out + r.calls).not.toContain(VALUE)
    })
  }
})
