// GSHAREDFOLDERGATE1219: the dashboard's runner of the sharing gate's --render-block mode (src/web/gate-block-render.ts).
// The interpreter is the hook launcher's rule (Dani 47607 K1), the child gets PATH alone, the payload on stdin, 3 s and
// 256 KiB, and at most 4 renders run (1 per requester, Dani 47607 K3). Every interpreter here is a FAKE injected by
// path (Samu 105586 S5: the real python runs only in the parity and the end-to-end test), a small sh script in a temp
// directory; nothing reaches the install's store.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROJECT_ROOT } from '../config.js'
import { guardedEnv } from './setup/live-session-guard.js'
import {
  renderGateBlock, resolveGatePython, parseGateRenderLine, _setGatePythonForTest, _setGatePathForTest, _setGateRendererForTest,
  GATE_PAYLOAD_MAX_BYTES, GATE_RENDER_MAX_OUTPUT, GATE_RENDER_MAX_CONCURRENT, GATE_PYTHON_CANDIDATES, GATE_PYTHON_TRUSTED_PREFIXES, GATE_RENDER_ENV,
} from '../web/gate-block-render.js'

let T = ''
const A64 = 'a'.repeat(64)
beforeAll(() => { T = realpathSync(mkdtempSync(join(tmpdir(), 'gate-block-render-'))) })
afterAll(() => { if (T.includes('gate-block-render-')) rmSync(T, { recursive: true, force: true }) })
afterEach(() => { _setGatePythonForTest(null); _setGatePathForTest(null); _setGateRendererForTest(null) })

function fake(name: string, body: string, mode = 0o755): string {
  const p = join(T, name)
  writeFileSync(p, `#!/bin/sh\n${body}\n`)
  chmodSync(p, mode)
  return p
}
/** A fake that answers one valid ok line whose block is the base64 of [what] (a shell pipeline's output). */
const answering = (name: string, what: string) => fake(name, `B=$( { ${what}; } | base64 | tr -d '\\n')\nprintf '{"ok":true,"category":"permission_change","anchor":"${A64}","block":"%s","canon":"c","public":false}\\n' "$B"`)
const ok = (name: string) => fake(name, `printf '{"ok":true,"category":"permission_change","anchor":"${A64}","block":"b","canon":"c","public":true}\\n'`)
const b64 = (s: string) => Buffer.from(s, 'base64').toString('utf8')

describe('the interpreter: the hook launcher\'s rule (Dani 47607 K1)', () => {
  it('the system locations are gate-run.sh interp()\'s, in its order; the trusted prefixes are the three system trees', () => {
    const launcher = readFileSync(join(PROJECT_ROOT, 'scripts', 'hooks', 'gate-run.sh'), 'utf-8')
    const line = launcher.split('\n').find((l) => l.includes('python3) f="$root/store/.hook-python"'))!
    expect(line.slice(line.indexOf('set -- ') + 7, line.indexOf(' ;;')).split(' ')).toEqual([...GATE_PYTHON_CANDIDATES])
    expect([...GATE_PYTHON_TRUSTED_PREFIXES]).toEqual(['/opt/homebrew/', '/usr/local/', '/usr/bin/'])
  })
  it('a recorded, absolute, executable path under a trusted prefix is used', () => {
    const py = fake('rec-ok', 'exit 0')
    writeFileSync(join(T, 'record-ok'), `${py}\n`)
    expect(resolveGatePython({ recordFile: join(T, 'record-ok'), candidates: [], trustedPrefixes: [`${T}/`] })).toBe(py)
  })
  it('a recorded path outside the trusted prefixes is not used: the first executable candidate is', () => {
    const py = fake('rec-outside', 'exit 0')
    const cand = fake('cand-1', 'exit 0')
    writeFileSync(join(T, 'record-outside'), `${py}\n`)
    expect(resolveGatePython({ recordFile: join(T, 'record-outside'), candidates: [join(T, 'missing'), cand] })).toBe(cand)
  })
  it('a recorded symlink under a trusted prefix that leads outside it is not used (the realpath decides)', () => {
    mkdirSync(join(T, 'trusted'), { recursive: true })
    mkdirSync(join(T, 'outside'), { recursive: true })
    const real = fake('outside/py', 'exit 0')
    symlinkSync(real, join(T, 'trusted', 'py'))
    const cand = fake('cand-2', 'exit 0')
    writeFileSync(join(T, 'record-link'), `${join(T, 'trusted', 'py')}\n`)
    const opts = { recordFile: join(T, 'record-link'), candidates: [cand], trustedPrefixes: [`${T}/trusted/`] }
    expect(resolveGatePython(opts)).toBe(cand)
    expect(resolveGatePython({ ...opts, trustedPrefixes: [`${T}/`] })).toBe(join(T, 'trusted', 'py'))
  })
  it('a recorded path that is not executable, or not absolute, is not used', () => {
    const py = fake('rec-noexec', 'exit 0', 0o644)
    const cand = fake('cand-3', 'exit 0')
    writeFileSync(join(T, 'record-noexec'), `${py}\n`)
    expect(resolveGatePython({ recordFile: join(T, 'record-noexec'), candidates: [cand], trustedPrefixes: [`${T}/`] })).toBe(cand)
    writeFileSync(join(T, 'record-rel'), 'rec-ok\n')
    expect(resolveGatePython({ recordFile: join(T, 'record-rel'), candidates: [cand], trustedPrefixes: [`${T}/`] })).toBe(cand)
  })
  it('no record and no executable candidate: none (the render is then unavailable)', () => {
    const noexec = fake('cand-noexec', 'exit 0', 0o644)
    expect(resolveGatePython({ recordFile: join(T, 'no-such-record'), candidates: [noexec, join(T, 'missing')] })).toBeNull()
  })
  it('an interpreter that cannot be started: unavailable', async () => {
    _setGatePythonForTest(join(T, 'does-not-exist'))
    expect(await renderGateBlock('{}', 'samu')).toEqual({ ok: false, code: 'unavailable' })
  })
})

describe('the child process', () => {
  it('argv is -I -S -X utf8 <gate> --render-block, and the payload arrives on stdin byte for byte', async () => {
    _setGatePythonForTest(answering('argv', 'for a in "$@"; do printf "%s\\n" "$a"; done; printf "STDIN:"; cat'))
    const payload = '{"op":"gdrive.shareFile","input":{"emailMessage":"Árvíztűrő 🙂"}}'
    const r = await renderGateBlock(payload, 'samu')
    expect(r.ok).toBe(true)
    const seen = b64((r as { block: string }).block)
    expect(seen).toBe(['-I', '-S', '-X', 'utf8', join(PROJECT_ROOT, 'scripts', 'hooks', 'calendar-invite-gate.py'), '--render-block', ''].join('\n') + `STDIN:${payload}`)
    _setGatePathForTest('/x/other-gate.py')
    expect(b64(((await renderGateBlock('{}', 'samu')) as { block: string }).block)).toContain('\n/x/other-gate.py\n')
  })
  it('the environment is PATH alone (no server secret reaches the gate), and the cwd is the install root', async () => {
    process.env.GATE_RENDER_TEST_SECRET = 'sk-not-for-the-child'
    try {
      _setGatePythonForTest(answering('env', 'env'))
      const r = await renderGateBlock('{}', 'samu')
      expect(r.ok).toBe(true)
      const env = b64((r as { block: string }).block)
      expect(env).not.toContain('sk-not-for-the-child')
      const vars = Object.fromEntries(env.split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
      const given = guardedEnv(GATE_RENDER_ENV) // what the suite's live-session seam makes of it
      expect(vars.PATH).toBe(given.PATH)
      expect(GATE_RENDER_ENV).toEqual({ PATH: '/usr/bin:/bin' })
      // the shell running the fake adds its own bookkeeping variables; nothing else
      for (const k of Object.keys(vars)) expect([...Object.keys(given), 'PWD', 'OLDPWD', 'SHLVL', '_'], k).toContain(k)
      if (vars.PWD !== undefined) expect(realpathSync(vars.PWD)).toBe(realpathSync(PROJECT_ROOT))
    } finally { delete process.env.GATE_RENDER_TEST_SECRET }
  })
  it('a gate that does not answer in 3 s: killed, timeout', async () => {
    _setGatePythonForTest(fake('sleeper', 'sleep 8'))
    const t0 = Date.now()
    expect(await renderGateBlock('{}', 'samu')).toEqual({ ok: false, code: 'timeout' })
    expect(Date.now() - t0).toBeLessThan(6000)
  }, 15_000)
  it('stdout past 256 KiB: killed, too_large', async () => {
    _setGatePythonForTest(fake('flood', `head -c ${GATE_RENDER_MAX_OUTPUT + 4096} /dev/zero | tr '\\000' a; sleep 8`))
    const t0 = Date.now()
    expect(await renderGateBlock('{}', 'samu')).toEqual({ ok: false, code: 'too_large' })
    expect(Date.now() - t0).toBeLessThan(2500)
  }, 15_000)
  it('a valid line but a non-zero exit, two lines, bad JSON, no newline: bad_output', async () => {
    const line = `{"ok":true,"category":"permission_change","anchor":"${A64}","block":"b","canon":"c","public":false}`
    for (const [name, body] of [
      ['exit1', `printf '%s\\n' '${line}'; exit 1`],
      ['two-lines', `printf '%s\\n%s\\n' '${line}' '${line}'`],
      ['bad-json', `printf '{"ok":true,\\n'`],
      ['no-newline', `printf '%s' '${line}'`],
      ['nothing', 'exit 0'],
      ['killed', 'kill -9 $$'],
    ]) {
      _setGatePythonForTest(fake(`bad-${name}`, body))
      expect(await renderGateBlock('{}', 'samu'), name).toEqual({ ok: false, code: 'bad_output' })
    }
  })
  it('the gate\'s own refusal codes pass through; any other code or a wrong shape is bad_output', () => {
    for (const code of ['bad_payload', 'unknown_op', 'bad_key', 'not_gated', 'internal']) {
      expect(parseGateRenderLine(`{"ok": false, "code": "${code}", "detail": "x"}\n`)).toEqual({ ok: false, code })
    }
    expect(parseGateRenderLine('{"ok": false, "code": "busy"}\n')).toEqual({ ok: false, code: 'bad_output' })
    expect(parseGateRenderLine('{"ok": false, "code": "unavailable"}\n')).toEqual({ ok: false, code: 'bad_output' })
    const good = { ok: true, category: 'calendar_invite', anchor: A64, block: 'b', canon: 'c', public: false }
    expect(parseGateRenderLine(`${JSON.stringify(good)}\n`)).toEqual(good)
    for (const bad of [{ ...good, anchor: 'A'.repeat(64) }, { ...good, anchor: 'a'.repeat(63) }, { ...good, public: 'false' }, { ...good, block: null },
      { ...good, category: 1 }, { ...good, canon: undefined }, { ...good, ok: 'true' }, [good], null]) {
      expect(parseGateRenderLine(`${JSON.stringify(bad)}\n`), JSON.stringify(bad)).toEqual({ ok: false, code: 'bad_output' })
    }
  })
  it('a valid object JSON.parse would still take over more than one line is bad_output: the form is exactly one line', () => {
    // The mutation run Samu asked for (105715, on fc18246e): with only the trailing-newline check left, no test failed, because two
    // full lines already fail JSON.parse. These do not: JSON.parse skips the whitespace around one object.
    const good = { ok: true, category: 'permission_change', anchor: A64, block: 'b', canon: 'c', public: false }
    const line = JSON.stringify(good)
    for (const [name, out] of [
      ['a trailing blank line', `${line}\n\n`],
      ['a leading blank line', `\n${line}\n`],
      ['pretty-printed', `${JSON.stringify(good, null, 2)}\n`],
    ]) {
      expect(JSON.parse(out), name).toEqual(good)
      expect(parseGateRenderLine(out), name).toEqual({ ok: false, code: 'bad_output' })
    }
  })
})

describe('the limits', () => {
  it('a payload past 32 KiB (UTF-8 bytes) is too_large and starts nothing; 32 KiB exactly is rendered', async () => {
    const marker = join(T, 'started')
    _setGatePythonForTest(fake('marker', `touch '${marker}'\nprintf '{"ok":true,"category":"permission_change","anchor":"${A64}","block":"b","canon":"c","public":false}\\n'`))
    // 2-byte characters: the cap counts bytes, not characters
    expect(await renderGateBlock('é'.repeat(GATE_PAYLOAD_MAX_BYTES / 2) + 'x', 'samu')).toEqual({ ok: false, code: 'too_large' })
    expect(existsSync(marker)).toBe(false)
    expect((await renderGateBlock('é'.repeat(GATE_PAYLOAD_MAX_BYTES / 2), 'samu')).ok).toBe(true)
    expect(existsSync(marker)).toBe(true)
  })
  it('at most 4 at once in all and 1 per requester: past that, busy at once; free again when they end', async () => {
    expect(GATE_RENDER_MAX_CONCURRENT).toBe(4)
    _setGatePythonForTest(fake('slow', `sleep 1\nprintf '{"ok":true,"category":"permission_change","anchor":"${A64}","block":"b","canon":"c","public":false}\\n'`))
    const running = ['a', 'b', 'c', 'd'].map((r) => renderGateBlock('{}', r))
    const t0 = Date.now()
    expect(await renderGateBlock('{}', 'e')).toEqual({ ok: false, code: 'busy' })
    expect(Date.now() - t0).toBeLessThan(500)
    const all = await Promise.all(running)
    for (const r of all) expect(r.ok).toBe(true)
    const first = renderGateBlock('{}', 'a')
    expect(await renderGateBlock('{}', 'a')).toEqual({ ok: false, code: 'busy' })
    expect((await renderGateBlock('{}', 'b')).ok).toBe(true)
    expect((await first).ok).toBe(true)
    expect((await renderGateBlock('{}', 'a')).ok).toBe(true)
    // a Gromzo post's slot (verifyGateRow: 'post:' + the requester) is not the requester's filing slot
    const filing = renderGateBlock('{}', 'a')
    expect((await renderGateBlock('{}', 'post:a')).ok).toBe(true)
    expect((await filing).ok).toBe(true)
  }, 20_000)
  it('the test seam replaces the whole render', async () => {
    _setGateRendererForTest(async (payload, requester) => ({ ok: false, code: payload === requester ? 'busy' : 'timeout' }))
    expect(await renderGateBlock('x', 'x')).toEqual({ ok: false, code: 'busy' })
    _setGateRendererForTest(null)
    _setGatePythonForTest(ok('ok-after-seam'))
    expect((await renderGateBlock('x', 'x')).ok).toBe(true)
  })
})
