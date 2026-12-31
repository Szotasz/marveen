// Proves the live-session-seam setup file does its job, also where a mock of child_process does not apply: nothing
// here is mocked. No case calls a real tmux or launchctl. The programs of these names are recorders in a scratch
// directory, so the file harms nothing even when the seam is broken; the record then turns the case red.
//
// It must NOT import './setup/live-session-seam.js': importing it installs the seam, and every case would pass with
// the file dropped from vitest.config.ts (the same trap as in user-systemd-seam.test.ts). The guard module has no
// side effects.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { exec, execFile, execFileSync, execSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { standIn } from './setup/live-session-guard.js'

const LIVE = `/tmp/tmux-${userInfo().uid}`
const NAMES = ['tmux', 'launchctl'] as const

describe.skipIf(process.env.MARVEEN_TEST_REAL_TMUX === '1')('live-session-seam', () => {
  let dir = ''
  let calls = ''
  let own = ''
  const recorded = (): string => (existsSync(calls) ? readFileSync(calls, 'utf-8') : '')
  const program = (path: string, body: string): string => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, body)
    chmodSync(path, 0o755)
    return path
  }

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'live-')))
    calls = join(dir, 'calls')
    own = join(dir, 'own')
    mkdirSync(own)
    for (const name of NAMES) program(join(dir, 'real', name), `#!/bin/sh\necho "${name} $*" >> '${calls}'\n`)
    // From here on these two are "the real ones" for the PATH rule.
    vi.stubEnv('MARVEEN_SEAM_REAL_TMUX', join(dir, 'real', 'tmux'))
    vi.stubEnv('MARVEEN_SEAM_REAL_LAUNCHCTL', join(dir, 'real', 'launchctl'))
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.doUnmock('node:child_process')
    rmSync(dir, { recursive: true, force: true })
  })

  it('this process has an empty tmux directory of its own and no TMUX', () => {
    expect(process.env.TMUX).toBeUndefined()
    expect(process.env.TMUX_TMPDIR).toMatch(/^\/tmp\/mt-[A-Za-z0-9]{6}\/[A-Za-z0-9_-]+$/)
    expect(statSync(process.env.TMUX_TMPDIR!).isDirectory()).toBe(true)
    // the longest socket name in the suite still fits (104 bytes on macOS)
    expect(join(realpathSync(process.env.TMUX_TMPDIR!), `tmux-${userInfo().uid}`, 'x'.repeat(30)).length).toBeLessThan(104)
  })

  describe.each(NAMES)('%s called by its full path', (name) => {
    const args = ['kill-server']
    it.each([
      ['spawn', (file: string) => spawn(file, args)],
      ['spawnSync', (file: string) => spawnSync(file, args)],
      ['execFile', (file: string) => execFile(file, args, () => undefined)],
      ['execFile, no arguments', (file: string) => execFile(file, () => undefined)],
      ['execFileSync', (file: string) => execFileSync(file, args, { timeout: 5000 })],
      ['execFileSync, options only', (file: string) => execFileSync(file, { timeout: 5000 })],
    ])('%s throws and starts nothing', (_, call) => {
      expect(() => call(join(dir, 'real', name))).toThrow(/a test may not/)
      expect(recorded()).toBe('')
    })

    it('the promise form throws at once, as it does for an argument the system cannot take', () => {
      expect(() => promisify(execFile)(join(dir, 'real', name), args)).toThrow(/a test may not/)
      expect(() => promisify(execFile)('/bin/echo', ['a\0b'])).toThrow(/null bytes/)
      expect(recorded()).toBe('')
    })

    it('a mock that passes the original through is no way around it', async () => {
      vi.resetModules()
      vi.doMock('node:child_process', async (original) => ({ ...(await original<object>()) }))
      const mocked = await import('node:child_process')
      expect(mocked.execFileSync).not.toBe(undefined)
      expect(() => mocked.execFileSync(join(dir, 'real', name), args)).toThrow(/a test may not/)
      expect(recorded()).toBe('')
    })

    it('a fake in the scratch directory runs, by its path and by its name', () => {
      const fake = program(join(dir, 'fake', name), '#!/bin/sh\necho fake\n')
      expect(execFileSync(fake, args, { encoding: 'utf-8' })).toBe('fake\n')
      const env = { PATH: `${dirname(fake)}:/usr/bin:/bin` }
      expect(execFileSync(name, args, { env, encoding: 'utf-8' })).toBe('fake\n')
    })

    it('a link to the real one, and a program outside the scratch directory, are no fakes', () => {
      mkdirSync(join(dir, 'link'))
      symlinkSync(join(dir, 'real', name), join(dir, 'link', name))
      expect(() => execFileSync(join(dir, 'link', name), args)).toThrow(/a test may not/)
      expect(() => execFileSync(name, args, { env: { PATH: `${join(dir, 'link')}:/usr/bin:/bin` } })).toThrow(/a test may not/)
      const outside = program(join(dir, 'outside', name), `#!/bin/sh\necho outside >> '${calls}'\n`)
      vi.stubEnv('TMPDIR', own)
      expect(() => execFileSync(outside, args)).toThrow(/a test may not/)
      expect(recorded()).toBe('')
    })
  })

  describe.each(NAMES)('%s started by a shell', (name) => {
    const path = (): string => `${join(dir, 'real')}:/usr/bin:/bin`
    it.each([
      ['a script', () => spawnSync('/bin/sh', ['-c', `${name} kill-server`], { env: { PATH: path() }, encoding: 'utf-8' })],
      ['the shell option', () => spawnSync(`${name} kill-server`, { shell: true, env: { PATH: path() }, encoding: 'utf-8' })],
      ['a command line', () => {
        try { return { status: 0, stderr: execSync(`${name} kill-server`, { env: { PATH: path() }, encoding: 'utf-8', stdio: 'pipe' }) } } catch (err) { return err as { status: number; stderr: string } }
      }],
    ])('%s gets the stand-in', (_, run) => {
      const result = run()
      expect(result.status).toBe(97)
      expect(result.stderr).toMatch(/a test may not/)
      expect(recorded()).toBe('')
    })

    it('a stub the test put on PATH itself still wins', () => {
      program(join(dir, 'stub', name), '#!/bin/sh\necho stub\n')
      expect(execFileSync('/bin/sh', ['-c', name], { env: { PATH: `${join(dir, 'stub')}:${path()}` }, encoding: 'utf-8' })).toBe('stub\n')
    })

    it('a PATH without it stays without it', () => {
      const bare = join(dir, 'bare')
      mkdirSync(bare)
      expect(spawnSync('/bin/sh', ['-c', `command -v ${name}`], { env: { PATH: bare } }).status).not.toBe(0)
    })
  })

  describe('the environment of a child', () => {
    const child = (env: NodeJS.ProcessEnv | undefined): string =>
      execFileSync('/bin/sh', ['-c', 'echo "$TMUX_TMPDIR|$TMUX"'], { encoding: 'utf-8', ...(env ? { env } : {}) }).trim()

    it('gets the empty directory: inherited, left out, missing, or the operator\'s', () => {
      const seam = `${process.env.TMUX_TMPDIR}|`
      expect(child(undefined)).toBe(seam)
      expect(child({ PATH: '/usr/bin:/bin' })).toBe(seam)
      expect(child({ TMUX_TMPDIR: join(dir, 'missing') })).toBe(seam) // tmux would fall back to /tmp
      expect(child({ TMUX_TMPDIR: '/tmp' })).toBe(seam)
      expect(child({ TMUX_TMPDIR: '/tmp/' })).toBe(seam)
      expect(child({ TMUX: `${LIVE}/default,1,0` })).toBe(seam)
    })

    it('keeps what the test chose for itself', () => {
      expect(child({ TMUX_TMPDIR: own })).toBe(`${own}|`)
      expect(child({ TMUX: 'fake' })).toBe(`${process.env.TMUX_TMPDIR}|fake`)
    })

    it('reaches the callback and promise forms of exec', async () => {
      const env = { PATH: '/usr/bin:/bin' }
      const out = await new Promise((done) => exec('echo "$TMUX_TMPDIR"', { env }, (_, stdout) => done(stdout.trim())))
      expect(out).toBe(process.env.TMUX_TMPDIR)
      expect((await promisify(exec)('echo "$TMUX_TMPDIR"', { env })).stdout.trim()).toBe(process.env.TMUX_TMPDIR)
    })
  })

  // One table for both languages: the check in this process and the stand-in's.
  describe.each<[string, string[], (() => string) | undefined, boolean]>([
    ['the version', ['-V'], undefined, true],
    ['a socket name', ['-L', 'mine', 'kill-server'], undefined, true],
    ['a socket name after another option', ['-f', '/dev/null', '-Lmine', 'kill-server'], undefined, true],
    ['a socket path', ['-S', '/tmp/elsewhere/s', 'kill-server'], undefined, true],
    ['a directory of its own', ['kill-server'], () => own, true],
    ['no server of its own', ['kill-server'], undefined, false],
    ['a missing directory', ['kill-server'], () => join(dir, 'missing'), false],
    ['the operator\'s directory', ['kill-server'], () => '/tmp/', false],
    ['the operator\'s socket', ['-S', `${LIVE}/default`, 'kill-server'], () => own, false],
    ['a socket name as an argument of the command', ['new-session', '-L', 'mine'], undefined, false],
  ])('tmux with %s', (_, args, home, allowed) => {
    const env = (): NodeJS.ProcessEnv => ({ PATH: '/usr/bin:/bin', ...(home ? { TMUX_TMPDIR: home() } : {}) })
    const line = allowed ? `tmux ${args.join(' ')}\n` : ''

    it(`${allowed ? 'runs' : 'is refused'} from this process`, () => {
      const run = (): unknown => execFileSync(join(dir, 'real', 'tmux'), args, { env: env() })
      if (allowed) run()
      else expect(run).toThrow(/a test may not/)
      expect(recorded()).toBe(line)
    })

    it(`${allowed ? 'runs' : 'is refused'} from a script`, () => {
      const file = program(join(dir, 'stand-in'), standIn('tmux'))
      // The directory is set by the script itself: one given in the environment is replaced before the stand-in starts.
      const [command, given] = home ? ['/bin/sh', ['-c', 'export TMUX_TMPDIR="$1"; shift; exec "$0" "$@"', file, home(), ...args]] : [file, args]
      const result = spawnSync(command, given, { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf-8' })
      expect(result.status).toBe(allowed ? 0 : 97)
      expect(recorded()).toBe(line)
    })
  })
})
