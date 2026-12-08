// HOSTINGERROUTERENV1208: the Hostinger AI Router key from the container's environment, into the vault once.
// Dani's conditions, each pinned here: the value reaches first-boot.sh only (not the code sync, not supervisor, not a
// process supervisor starts); it is never in a log line, a command line, the .env or the settings API; a stored key is
// never overwritten. The real docker/entrypoint.sh and docker/first-boot.sh run in a temp tree with stubs around them.
// The values below are made up in the router key's shape; none is a key.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  importRouterKeyFromEnv, runRouterKeyImport, ROUTER_KEY_ENV, ROUTER_KEY_IMPORT_LINES, type RouterKeyImportDeps,
} from '../web/hostinger-router-env.js'
import { HOSTINGER_ROUTER_VAULT_KEY, HOSTINGER_ROUTER_VAULT_LABEL } from '../web/hostinger-router.js'
import { SETTINGS_REGISTRY } from '../config-registry.js'

const KEY = 'sk-hstgr-' + 'FAKEprobeKEY0'.repeat(3)
const OTHER = 'sk-hstgr-' + 'OTHERfakeKEY1'.repeat(3)

function fakeVault(initial: string | null = null, opts: { getThrows?: boolean; setThrows?: boolean; hostinger?: boolean } = {}) {
  const writes: Array<[string, string, string]> = []
  let value = initial
  const deps: RouterKeyImportDeps = {
    available: () => opts.hostinger ?? true,
    get: (id) => { if (opts.getThrows) throw new Error('unreadable'); return id === HOSTINGER_ROUTER_VAULT_KEY ? value : null },
    set: (id, label, v) => { if (opts.setThrows) throw new Error('disk full'); writes.push([id, label, v]); value = v },
  }
  return { deps, writes }
}

describe('importRouterKeyFromEnv', () => {
  it('a valid key on a Hostinger install with an empty vault: stored under the router\'s own vault id and label', () => {
    const v = fakeVault()
    expect(importRouterKeyFromEnv(`  ${KEY}\n`, '/x', v.deps)).toBe('stored')
    expect(v.writes).toEqual([[HOSTINGER_ROUTER_VAULT_KEY, HOSTINGER_ROUTER_VAULT_LABEL, KEY]])
  })

  it('nothing set, or only blanks: nothing happens', () => {
    for (const raw of [undefined, '', '   ']) {
      const v = fakeVault()
      expect(importRouterKeyFromEnv(raw, '/x', v.deps)).toBe('absent')
      expect(v.writes).toEqual([])
    }
  })

  it('the router\'s own check (checkRouterKey): a wrong prefix, too short, too long or with a space is not taken', () => {
    for (const raw of ['sk-ant-' + 'x'.repeat(30), 'sk-hstgr-short', 'sk-hstgr-' + 'y'.repeat(600), 'sk-hstgr-abc def ghi jkl mno']) {
      const v = fakeVault()
      expect(importRouterKeyFromEnv(raw, '/x', v.deps), raw.slice(0, 12)).toBe('invalid')
      expect(v.writes).toEqual([])
    }
  })

  it('not a Hostinger install (no store/.platform marker): not taken', () => {
    const v = fakeVault(null, { hostinger: false })
    expect(importRouterKeyFromEnv(KEY, '/x', v.deps)).toBe('not-hostinger')
    expect(v.writes).toEqual([])
  })

  it('condition 3: a key already in the vault is never overwritten, the same one or a different one', () => {
    const same = fakeVault(KEY)
    expect(importRouterKeyFromEnv(KEY, '/x', same.deps)).toBe('already-stored')
    const other = fakeVault(OTHER)
    expect(importRouterKeyFromEnv(KEY, '/x', other.deps)).toBe('other-key-stored')
    expect([...same.writes, ...other.writes]).toEqual([])
  })

  it('a vault it cannot read is not written blind; a failed write is said so', () => {
    const unreadable = fakeVault(null, { getThrows: true })
    expect(importRouterKeyFromEnv(KEY, '/x', unreadable.deps)).toBe('vault-unreadable')
    expect(unreadable.writes).toEqual([])
    expect(importRouterKeyFromEnv(KEY, '/x', fakeVault(null, { setThrows: true }).deps)).toBe('write-failed')
  })

  it('runRouterKeyImport takes the variable out of the environment it was given, before the import', () => {
    const env: NodeJS.ProcessEnv = { [ROUTER_KEY_ENV]: KEY, PATH: '/usr/bin' }
    let seenDuringImport: unknown = 'not called'
    const v = fakeVault()
    const deps = { ...v.deps, set: (id: string, l: string, val: string) => { seenDuringImport = env[ROUTER_KEY_ENV]; v.deps.set(id, l, val) } }
    expect(runRouterKeyImport(env, '/x', deps)).toBe('stored')
    expect(ROUTER_KEY_ENV in env).toBe(false)
    expect(seenDuringImport).toBeUndefined()
    expect(env.PATH).toBe('/usr/bin')
  })

  it('condition 2: the import itself prints nothing that carries the value (stdout, stderr, console)', () => {
    // Dani 92197 (#3392 review): a mutant that printed the raw value from runRouterKeyImport passed the suite.
    const out: string[] = []
    const grab = (...a: unknown[]) => { out.push(a.map(String).join(' ')); return true }
    const spies = [
      vi.spyOn(process.stdout, 'write').mockImplementation(grab as never),
      vi.spyOn(process.stderr, 'write').mockImplementation(grab as never),
      ...(['log', 'info', 'warn', 'error', 'debug'] as const).map((l) => vi.spyOn(console, l).mockImplementation(grab)),
    ]
    try {
      expect(runRouterKeyImport({ [ROUTER_KEY_ENV]: KEY }, '/x', fakeVault().deps)).toBe('stored')
      expect(runRouterKeyImport({ [ROUTER_KEY_ENV]: KEY }, '/x', fakeVault(OTHER).deps)).not.toBe('stored')
      expect(runRouterKeyImport({ [ROUTER_KEY_ENV]: KEY }, '/x', fakeVault(null, { setThrows: true }).deps)).toBe('write-failed')
    } finally { for (const sp of spies) sp.mockRestore() }
    expect(out.join('\n')).not.toContain(KEY)
  })

  it('condition 2: no outcome line carries a value', () => {
    for (const line of Object.values(ROUTER_KEY_IMPORT_LINES)) {
      expect(line).not.toMatch(/sk-hstgr-[A-Za-z0-9]/)
      expect(line).not.toContain(KEY)
    }
  })

  it('condition 2: the variable is no setting (so neither the settings API nor the config registry ever reads it)', () => {
    expect(SETTINGS_REGISTRY.map((d) => d.key)).not.toContain(ROUTER_KEY_ENV)
    const registrySrc = readFileSync(join(__dirname, '..', 'config-registry.ts'), 'utf-8')
    expect(registrySrc).not.toContain(ROUTER_KEY_ENV)
  })
})

// --- docker/entrypoint.sh: who gets the variable ----------------------------------------------------------------------
const ENTRYPOINT = join(__dirname, '..', '..', 'docker', 'entrypoint.sh')
const FIRSTBOOT = join(__dirname, '..', '..', 'docker', 'first-boot.sh')
let base: string | null = null
afterEach(() => { if (base !== null) rmSync(base, { recursive: true, force: true }); base = null })

/** A stub that records, per name, whether the variable is in its environment, equal to KEY, and in its argv; and runs
 *  one child (a process the stub starts: a sub-agent stand-in for supervisor) that records the same. */
function recorder(dir: string, name: string, report: string, opts: { child?: boolean; exit?: number } = {}): string {
  const p = join(dir, name)
  writeFileSync(p, `#!/bin/bash
rec() { v="\${${ROUTER_KEY_ENV}-<unset>}"; if [ "$v" = "<unset>" ]; then s=absent; elif [ -z "$v" ]; then s=empty; elif [ "$v" = "${KEY}" ]; then s=equal; else s=other; fi
  a=no; case "$*" in *sk-hstgr-*) a=yes ;; esac; printf '%s env=%s argv=%s\\n' "$1" "$s" "$a" >> "${report}"; }
rec "${name}" "$@"
env | grep -v '^${ROUTER_KEY_ENV}=' | grep -qF '${KEY}' && printf '%s carries the value under another name\\n' "${name}" >> "${report}.leaks"
${opts.child ? `bash -c 'v="\${${ROUTER_KEY_ENV}-<unset>}"; if [ "$v" = "<unset>" ]; then s=absent; elif [ -z "$v" ]; then s=empty; else s=present; fi; printf "%s env=%s argv=no\\n" "${name}-child" "$s" >> "${report}"'` : ''}
exit ${opts.exit ?? 0}
`)
  chmodSync(p, 0o755)
  return p
}

function runEntrypoint(withKey: boolean) {
  base = mkdtempSync(join(tmpdir(), 'hre-entry-'))
  const dockerDir = join(base, 'opt-marveen-docker')
  mkdirSync(dockerDir)
  const report = join(base, 'report.txt')
  writeFileSync(report, '')
  recorder(dockerDir, 'seed-snapshot.sh', report)
  recorder(dockerDir, 'code-sync.py', report)
  recorder(dockerDir, 'first-boot.sh', report, { child: true })
  const supervisord = recorder(base, 'supervisord', report, { child: true })
  // The real script, with its fixed paths pointed at the stubs (python3 -I runs the code sync: a bash stub here).
  const src = readFileSync(ENTRYPOINT, 'utf-8')
    .split('/opt/marveen-docker/').join(dockerDir + '/')
    .split('/usr/bin/supervisord').join(supervisord)
    .split('python3 -I ').join('bash ')
  const script = join(base, 'entrypoint.sh')
  writeFileSync(script, src)
  const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: base }
  if (withKey) env[ROUTER_KEY_ENV] = KEY
  const r = spawnSync('bash', [script], { env, encoding: 'utf-8' })
  const leaks = existsSync(report + '.leaks') ? readFileSync(report + '.leaks', 'utf-8').trim().split('\n') : []
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? ''), lines: readFileSync(report, 'utf-8').trim().split('\n'), leaks }
}

describe('docker/entrypoint.sh (condition 1: only first-boot.sh gets it)', () => {
  it('with the key set: first-boot.sh has it in its environment, nobody else; nobody has it on the command line', () => {
    const r = runEntrypoint(true)
    expect(r.code, r.out).toBe(0)
    expect(r.lines).toEqual([
      'seed-snapshot.sh env=absent argv=no',
      'code-sync.py env=absent argv=no',
      'first-boot.sh env=equal argv=no',
      'first-boot.sh-child env=present argv=no', // inside first-boot.sh, before its own unset (the real one is pinned below)
      'supervisord env=absent argv=no',
      'supervisord-child env=absent argv=no',
    ])
    expect(r.out).not.toContain(KEY)
    // By the value, not the name (Dani 92197): an `export` of the entrypoint's copy, or a `set -a`, would hand the
    // value to the code sync and the seed snapshot under another name.
    expect(r.leaks).toEqual([])
  })

  it('without the key: the same start, no value anywhere (first-boot.sh sees an empty variable and skips the import)', () => {
    const r = runEntrypoint(false)
    expect(r.code, r.out).toBe(0)
    expect(r.lines.filter((l) => !l.includes('env=absent'))).toEqual(['first-boot.sh env=empty argv=no', 'first-boot.sh-child env=empty argv=no'])
    expect(r.lines.filter((l) => /env=(equal|other|present)/.test(l))).toEqual([])
  })
})

// --- docker/first-boot.sh: the CLI gets it in its environment, never as an argument; .env never gets it -------------
function runFirstBoot(withKey: boolean) {
  base = mkdtempSync(join(tmpdir(), 'hre-fb-'))
  const install = join(base, 'opt-marveen')
  const home = join(base, 'home')
  mkdirSync(join(install, 'dist', 'web'), { recursive: true })
  mkdirSync(home, { recursive: true })
  const report = join(base, 'report.txt')
  writeFileSync(report, '')
  // `node dist/web/hostinger-router-env-cli.js`: a node on PATH that records like the stubs above.
  const bin = join(base, 'bin')
  mkdirSync(bin)
  recorder(bin, 'node', report)
  const env: Record<string, string> = { PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`, HOME: home, MARVEEN_INSTALL_DIR: install, MARVEEN_PLATFORM: 'hostinger' }
  if (withKey) env[ROUTER_KEY_ENV] = KEY
  // As docker-first-boot-lang.test.ts: the temp install has no scripts/lib, so the script stops at the seed helpers,
  // after this step.
  const r = spawnSync('bash', [FIRSTBOOT], { env, encoding: 'utf-8' })
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? ''), lines: readFileSync(report, 'utf-8').trim().split('\n').filter(Boolean), dotEnv: readFileSync(join(install, '.env'), 'utf-8') }
}

describe('docker/first-boot.sh', () => {
  it('with the key: the CLI runs once, with the key in its environment and not on its command line; .env stays clean', () => {
    const r = runFirstBoot(true)
    expect(r.out).toContain('scripts/lib/seed-refresh.sh is missing')
    expect(r.lines).toEqual(['node env=equal argv=no'])
    expect(r.dotEnv).not.toContain(ROUTER_KEY_ENV)
    expect(r.dotEnv).not.toContain(KEY)
    expect(r.out).not.toContain(KEY)
  })

  it('without the key: the CLI does not run', () => {
    expect(runFirstBoot(false).lines).toEqual([])
  })

  it('the variable is unset right after the import, before anything else first-boot.sh starts', () => {
    const src = readFileSync(FIRSTBOOT, 'utf-8')
    const cli = src.indexOf('node dist/web/hostinger-router-env-cli.js')
    const unset = src.indexOf('unset MARVEEN_HOSTINGER_ROUTER_KEY')
    expect(cli).toBeGreaterThan(-1)
    expect(unset).toBeGreaterThan(cli)
    // nothing that starts a process between the two
    expect(src.slice(cli, unset).split('\n').filter((l) => l.trim() && !l.trim().startsWith('#'))).toEqual([
      'node dist/web/hostinger-router-env-cli.js || say "WARN: the Hostinger AI Router key from the environment was not taken"',
      'fi',
    ])
    // and it comes before the seed helpers, the plugin install (claude) and the hooks
    for (const later of ['. scripts/lib/seed-refresh.sh', 'claude plugin install', 'bash scripts/sync-hooks.sh']) {
      expect(src.indexOf(later), later).toBeGreaterThan(unset)
    }
    expect(existsSync(FIRSTBOOT)).toBe(true)
  })
})
