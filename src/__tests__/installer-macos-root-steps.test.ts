/**
 * MACROOTFROMCLONE1106: install-macos.sh runs no clone code as root, and leaves the sudo password out of clone
 * code's reach. The clone (~/marveen) is the user's: anything running as that user (an agent) can rewrite it, so a
 * root step that ran a clone file, or clone code that ran while the password was still in the installer's memory,
 * would hand the agent root on the next install.
 *
 * The boundary these rules keep: the installer itself. The user's login environment (profile, PATH, HOME) is out
 * of it (only a separate admin account separates); the Bridge's own launch is BRIDGECLEANENV1106.
 *
 * Nothing here runs the installer: the rules read the shipped text, and the embedded helpers are cut out and run.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const ROOT = process.cwd()
const MAC = readFileSync(join(ROOT, 'install-macos.sh'), 'utf8')
const WRITER = readFileSync(join(ROOT, 'scripts', 'lib', 'managed-settings-write.py'), 'utf8')
const LINES = MAC.split('\n')

/** Each line with whether it is shell code: comments and the bodies of heredocs are not. */
const CODE: Array<{ i: number; l: string }> = (() => {
  const out: Array<{ i: number; l: string }> = []
  let end: string | null = null
  LINES.forEach((l, i) => {
    if (end !== null) {
      if (l === end || l.trim() === end) end = null
      return
    }
    if (/^\s*#/.test(l)) return
    out.push({ i, l })
    const m = /<<-?\s*'?"?([A-Za-z_][A-Za-z0-9_]*)'?"?/.exec(l)
    if (m && !/<<</.test(l)) end = m[1]!
  })
  return out
})()

/** The line of the reset that ends the root part (the sudo login dropped, the password unset). */
const RESET = LINES.findIndex((l) => l === 'unset __MARVEEN_SUDO_PW')

function heredoc(open: string, close: string): string {
  const start = MAC.indexOf(open)
  const end = MAC.indexOf(`\n${close}\n`, start)
  expect(start, open).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  return MAC.slice(start + open.length, end + 1)
}

describe('the root steps run no clone code', () => {
  it('the managed-settings writer is embedded, byte-equal to scripts/lib/managed-settings-write.py', () => {
    expect(heredoc("/usr/bin/sudo /usr/bin/python3 -I -S - \"$@\" <<'MSW_PY'\n", 'MSW_PY')).toBe(WRITER)
  })

  // BRIDGESSHDSTREAMLOCALMAC1207
  it('the sshd step is embedded, byte-equal to scripts/sshd-streamlocal-lock.sh, under a clean environment', () => {
    const run = `/usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin /bin/bash --noprofile --norc -c 's="$(/bin/cat)"; eval "$s"' sshd-streamlocal-lock.sh`
    expect(heredoc("sshd_lock_src() {\n  /bin/cat <<'SL_SH'\n", 'SL_SH')).toBe(readFileSync(join(ROOT, 'scripts', 'sshd-streamlocal-lock.sh'), 'utf8'))
    expect(MAC).toContain(`\n  /usr/bin/sudo ${run} --user "$1" <<<"$(sshd_lock_src)"\n}\n`)
    // the question of a repeated install: the same code, without root, writes nothing
    expect(MAC).toContain(`\n  ${run} --check --user "$1" <<<"$(sshd_lock_src)" >/dev/null 2>&1\n}\n`)
  })

  it('the sshd step is called once, before the reset', () => {
    const calls = CODE.filter(({ l }) => l.trim() === 'sshd_lock_step').map(({ i }) => i)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toBeLessThan(RESET)
  })

  it('every sudo in command position names /usr/bin/sudo (a PATH entry like ~/.bun/bin is the user\'s)', () => {
    // the Bridge derive step's own command-position rule, so the same lines are judged
    const bare = /(^\s*(?:(?:if|elif|while|until|then|do|else|!)\s+)?|\|\|?\s*|&&\s*|;\s*|\$\(\s*)sudo /
    const hits = CODE.filter(({ l }) => bare.test(l)).map(({ i, l }) => `${i + 1}: ${l.trim()}`)
    expect(hits).toEqual([])
  })

  it('no root command takes a path in the install dir', () => {
    const hits = CODE.filter(({ l }) => /\bsudo\b[^#]*"\$INSTALL_DIR\//.test(l)).map(({ i, l }) => `${i + 1}: ${l.trim()}`)
    expect(hits).toEqual([])
  })

  it('the user\'s shell profile is never sourced into the installer', () => {
    const hits = CODE.filter(({ l }) => /(^|[;&|]\s*|\s)(source|\.)\s+"?\$HOME\/\.(bashrc|zshrc|profile|bash_profile|zprofile)/.test(l))
    expect(hits.map(({ i, l }) => `${i + 1}: ${l.trim()}`)).toEqual([])
  })

  it('the clone\'s gate script is not run on the install path', () => {
    expect(CODE.some(({ l }) => l.includes('scripts/ensure-managed-channels-enabled.sh'))).toBe(false)
  })
})

describe('the root part ends before any clone code runs', () => {
  it('the reset drops the sudo login and unsets the Bridge password and run_priv', () => {
    expect(RESET).toBeGreaterThan(-1)
    expect(LINES[RESET - 1]).toBe('command /usr/bin/sudo -K 2>/dev/null || true')
    expect(LINES[RESET + 1]).toBe('unset -f run_priv')
  })

  it('every root step comes before the reset', () => {
    const root = CODE.filter(({ l }) => /\/usr\/bin\/sudo\b/.test(l) || /^\s*(if !?\s*)?root_npm_install_global\b/.test(l) || /managed_write "\$MANAGED_FILE"/.test(l))
    expect(root.length).toBeGreaterThan(0)
    const after = root.filter(({ i }) => i > RESET).map(({ i, l }) => `${i + 1}: ${l.trim()}`)
    expect(after).toEqual([])
  })

  it('clone code runs only after the reset (install-lang.sh on a non-Bridge run is outside the boundary)', () => {
    expect(RESET).toBeGreaterThan(-1)
    const clone = /npm install --loglevel|npm run build|(^|\s|\$\()\.\s+"\$INSTALL_DIR\/|bash "\$INSTALL_DIR\/|node "\$INSTALL_DIR\/|^\s*"\$INSTALL_DIR\/scripts\//
    const before = CODE.filter(({ i, l }) => i < RESET && clone.test(l)).map(({ i, l }) => `${i + 1}: ${l.trim()}`)
    expect(before).toEqual([])
    expect(CODE.some(({ i, l }) => i > RESET && clone.test(l))).toBe(true)
  })

  it('before the reset every python runs as /usr/bin/python3 -I -S (no cwd import, no site-packages, no PATH)', () => {
    expect(RESET).toBeGreaterThan(-1)
    const bad = CODE.filter(({ i, l }) => i < RESET && /(^|[\s($])python3\b/.test(l) && !/\/usr\/bin\/python3 -I -S\b/.test(l))
    expect(bad.map(({ i, l }) => `${i + 1}: ${l.trim()}`)).toEqual([])
  })

  it('the root npm route drops its sudo login right after', () => {
    const call = LINES.findIndex((l) => l.includes('if ! root_npm_install_global @anthropic-ai/claude-code; then'))
    expect(call).toBeGreaterThan(-1)
    const drop = LINES.findIndex((l, i) => i > call && l.trim() === 'command /usr/bin/sudo -K 2>/dev/null || true')
    expect(drop - call).toBeLessThanOrEqual(7)
  })
})

describe('the embedded helpers, run', () => {
  const dirs: string[] = []
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
  const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'macroot-')); dirs.push(d); return d }

  // read lazily: a missing helper fails its own test, not the whole file's collection
  const has = (file: string, ...want: string[]): number =>
    spawnSync('python3', ['-I', '-S', '-', file, ...want], {
      input: heredoc("  /usr/bin/python3 -I -S - \"$@\" 2>/dev/null <<'MSH_PY'\n", 'MSH_PY'),
    }).status ?? -1

  it('managed_has: 0 only when every wanted entry is there (read as the user, nothing written)', () => {
    const d = tmp()
    const f = join(d, 'managed-settings.json')
    expect(has(f, '--channels')).toBe(1) // missing
    writeFileSync(f, '{not json')
    expect(has(f, '--channels')).toBe(1)
    writeFileSync(f, JSON.stringify({ channelsEnabled: true, allowedChannelPlugins: [{ plugin: 'discord', marketplace: 'claude-plugins-official' }] }))
    expect(has(f, '--channels')).toBe(0)
    expect(has(f, 'discord@claude-plugins-official')).toBe(0)
    expect(has(f, 'discord@claude-plugins-official', 'telegram@claude-plugins-official')).toBe(1)
    writeFileSync(f, JSON.stringify({ channelsEnabled: 'true' }))
    expect(has(f, '--channels')).toBe(1) // only a real true
    writeFileSync(f, '[]')
    expect(has(f, '--channels')).toBe(1)
  })

  const fn = (name: string): string => {
    const start = MAC.indexOf(`${name}() {`)
    expect(start, name).toBeGreaterThan(-1)
    return MAC.slice(start, MAC.indexOf('\n}\n', start) + 3)
  }

  it('macos_mode_root_only: only the owner may write, unless sticky (Dani 72109: the group-writable branch)', () => {
    const body = `${fn('macos_mode_root_only')}\n`
    const run = (m: string) => spawnSync('/bin/bash', ['-c', `${body}macos_mode_root_only "$1"`, 'bash', m]).status
    for (const m of ['0755', '0700', '0555', '0644', '1777', '1775', '1757']) expect(run(m), m).toBe(0)
    // 0775: root-owned and admin-group-writable, the macOS case the stat-based tests cannot build without root
    for (const m of ['0775', '0757', '0777', '0720', '0702', '2775', '4757']) expect(run(m), m).toBe(1)
    // not four octal digits: refused, never read as a number
    for (const m of ['', '755', '00755', '0758', 'abcd', '07 5', '-755']) expect(run(m), JSON.stringify(m)).toBe(1)
  })

  it('macos_root_only_chain decides every mode through macos_mode_root_only', () => {
    const chain = fn('macos_root_only_chain')
    expect(chain).toContain('macos_mode_root_only "$m" || return 1')
    expect(chain).not.toMatch(/8#022|8#1000/)
  })

  it.skipIf(process.platform !== 'darwin')('macos_root_only_path: a system file passes, a user file and a user dir chain do not', () => {
    const body = `${fn('macos_mode_root_only')}\n${fn('macos_root_only_chain')}\n${fn('macos_root_only_path')}\n`
    const run = (p: string) => spawnSync('/bin/bash', ['-c', `${body}macos_root_only_path "$1"`, 'bash', p]).status
    expect(run('/bin/ls')).toBe(0)
    const d = tmp()
    const f = join(d, 'x')
    writeFileSync(f, 'x')
    expect(run(f)).toBe(1)
    expect(run('/no/such/file')).toBe(1)
  })

  it.skipIf(process.platform !== 'darwin')('root_npm_install_global: refuses a user-owned npm or node, and never reaches sudo', () => {
    const d = tmp()
    const bin = join(d, 'bin')
    mkdirSync(bin)
    for (const n of ['npm', 'node']) { writeFileSync(join(bin, n), '#!/bin/sh\nexit 0\n'); chmodSync(join(bin, n), 0o755) }
    const body = `${fn('macos_mode_root_only')}\n${fn('macos_root_only_chain')}\n${fn('macos_root_only_path')}\n${fn('root_npm_install_global')}\n`
    // a stub /usr/bin/sudo cannot be planted; a refusal returns before it, so the run is quick and quiet
    const r = spawnSync('/bin/bash', ['-c', `${body}root_npm_install_global @anthropic-ai/claude-code; echo "rc=$?"`], {
      encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: d }, timeout: 20_000,
    })
    expect(r.stdout.trim()).toBe('rc=1')
  })
})
