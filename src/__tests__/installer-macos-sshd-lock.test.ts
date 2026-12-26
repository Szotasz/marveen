// BRIDGESSHDSTREAMLOCALMAC1207: how install-macos.sh runs its sshd step. The helpers are cut from the shipped script;
// the root call is replaced by a stub, so nothing here asks for a password or touches sshd. That the embedded root code
// is scripts/sshd-streamlocal-lock.sh is pinned in installer-macos-root-steps.test.ts, what its --check answers in
// scripts/__tests__/sshd-streamlocal-lock.test.sh; the real sshd is measured in a VM.
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const ROOT = process.cwd()
const MAC = readFileSync(join(ROOT, 'install-macos.sh'), 'utf8')

const fn = (name: string): string => {
  const start = MAC.indexOf(`\n${name}() {`)
  expect(start, name).toBeGreaterThan(-1)
  return MAC.slice(start + 1, MAC.indexOf('\n}\n', start) + 3)
}

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

interface Case {
  lang?: 'hu' | 'en'
  /** the root call: its output and exit code */
  root?: { say: string; rc: number }
  /** what the question without root says (its exit code; default 3, not in place) */
  check?: number
  noSshd?: boolean
}

function step(c: Case): { out: string; rootCalls: string[] } {
  const d = mkdtempSync(join(tmpdir(), 'sshd-step-'))
  dirs.push(d)
  const user = spawnSync('/usr/bin/id', ['-un'], { encoding: 'utf8' }).stdout.trim()
  if (c.noSshd !== true) {
    writeFileSync(join(d, 'sshd'), '#!/bin/bash\n')
    chmodSync(join(d, 'sshd'), 0o755)
  }
  const helpers = ['sshd_lock_cmd', 'sshd_lock_step']
    .map(fn)
    .join('')
    .replaceAll('/usr/sbin/sshd', join(d, 'sshd'))
  const script = `set -e
DIM=""; NC=""
. "${ROOT}/install-lang.sh"
ok() { echo "OK $*"; }
warn() { echo "WARN $*"; }
sshd_lock_root() { echo "$1" >> "${d}/root"; printf '%s\n' "$STUB_SAY"; return "$STUB_RC"; }
sshd_lock_in_place() { [ "$1" = "$(/usr/bin/id -un)" ] || exit 9; return ${c.check ?? 3}; }
${helpers}
sshd_lock_step
echo END`
  const r = spawnSync('/bin/bash', ['-c', script], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', MARVEEN_LANG: c.lang ?? 'en', MARVEEN_REF: 'v9.9.9', STUB_SAY: c.root?.say ?? '', STUB_RC: String(c.root?.rc ?? 0) },
  })
  const calls = spawnSync('/bin/cat', [join(d, 'root')], { encoding: 'utf8' }).stdout
  return { out: (r.stdout + r.stderr).replaceAll(user, 'USER'), rootCalls: calls.replaceAll(user, 'USER').split('\n').filter(Boolean) }
}

describe('sshd_lock_step', () => {
  it('runs the root step for the installer user, after saying why macOS may ask for a password', () => {
    const r = step({ root: { say: 'sshd-streamlocal-lock: drop-in written.', rc: 0 } })
    expect(r.rootCalls).toEqual(['USER'])
    expect(r.out.trim().split('\n').map((l) => l.trim())).toEqual([
      'SSH: tightening one SSH setting for your user; macOS may ask for your password for this.',
      'OK SSH: no unix-socket forwarding through sshd for USER',
      'END',
    ])
  })

  it('with all of it in place there is no root step, so no password question', () => {
    const r = step({ check: 0 })
    expect(r.rootCalls).toEqual([])
    expect(r.out.trim().split('\n')).toEqual(['OK SSH: no unix-socket forwarding through sshd for USER', 'END'])
  })

  it.each([1, 2, 3])('any other answer (%i): the root step runs, no false OK', (check) => {
    expect(step({ check }).rootCalls).toEqual(['USER'])
  })

  it('a failure warns, shows the reason and the manual command, and the install goes on', () => {
    const r = step({ lang: 'hu', root: { say: "= sshd's effective value for x: local\nsshd-streamlocal-lock: for x it is 'yes', not local", rc: 1 } })
    expect(r.out).toContain('WARN SSH: az sshd-beállítás szigorítása nem sikerült (a telepítés folytatódik)')
    expect(r.out).toContain("it is 'yes', not local")
    expect(r.out).not.toContain("= sshd's effective value")
    expect(r.out).toContain('A fenti ok javítása után egy rendszergazda futtassa:')
    expect(r.out).toContain(
      `    sudo /usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin /bin/bash -c 'd=$(mktemp -d) && curl -fsSL https://raw.githubusercontent.com/Szotasz/marveen/v9.9.9/scripts/sshd-streamlocal-lock.sh -o "$d/sshd-streamlocal-lock.sh" && bash "$d/sshd-streamlocal-lock.sh" --user USER'`,
    )
    expect(r.out.trimEnd().endsWith('END')).toBe(true)
  })

  it('a refused password (no output at all) is also only a warning', () => {
    const r = step({ root: { say: '', rc: 1 } })
    expect(r.out).toContain('WARN SSH: the sshd setting could not be tightened')
    expect(r.out.trimEnd().endsWith('END')).toBe(true)
  })

  it('no sshd on the machine: says so, no root step', () => {
    const r = step({ noSshd: true })
    expect(r.rootCalls).toEqual([])
    expect(r.out).toContain('OK SSH: no SSH server on this machine')
  })
})
