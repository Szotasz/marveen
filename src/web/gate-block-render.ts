// GSHAREDFOLDERGATE1219 (Marveen 105544 (B)): the dashboard checks a filed permission_change / calendar_invite request
// against the sharing gate's OWN block, never a port of it. The gate (scripts/hooks/calendar-invite-gate.py) has a
// --render-block mode: the request's stored action_payload on stdin, exactly one ASCII JSON line on stdout, exit 0
// always. This file runs that mode and reads its line; permission-change-spec.ts decides what the answer means.
//
// The interpreter is the hook launcher's (scripts/hooks/gate-run.sh interp()), resolved on every call, never on the
// dashboard's PATH and never from an env variable (F1): the python3 the dashboard recorded at start
// (store/.hook-python), only when it is absolute, executable and its realpath lies under one of the system prefixes
// (Dani 47607 K1: the record is one file, a symlink in it must not lead elsewhere); else the first executable of the
// three system locations; none: 'unavailable'. A brew upgrade that removes the recorded path falls through by itself.
//
// The child gets -I -S -X utf8, an environment of PATH alone (no server secret reaches it), the payload on stdin (never
// argv), 3 s, and 256 KiB of stdout; at most 4 renders run at once, at most 1 per requester (Dani 47607 K3), anything
// past that is 'busy' at once. Anything but one well-formed line from a clean exit is 'bad_output'.
import { spawn } from 'node:child_process'
import { accessSync, constants, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { PROJECT_ROOT } from '../config.js'
import { logger } from '../logger.js'
import { HOOK_PYTHON_PATH } from './gate-launcher.js'

/** The largest action_payload the renderer takes (UTF-8 bytes), checked before anything is started. */
export const GATE_PAYLOAD_MAX_BYTES = 32 * 1024
/** The renderer's whole stdout at most: the payload cap times the gate's \uXXXX escaping (about 6x), with room. */
export const GATE_RENDER_MAX_OUTPUT = 256 * 1024
export const GATE_RENDER_TIMEOUT_MS = 3000
export const GATE_RENDER_MAX_CONCURRENT = 4
/** gate-run.sh interp(): the system locations, in its order. */
export const GATE_PYTHON_CANDIDATES: readonly string[] = ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3']
/** Dani 47607 K1: the prefixes the recorded interpreter's realpath must lie under. */
export const GATE_PYTHON_TRUSTED_PREFIXES: readonly string[] = ['/opt/homebrew/', '/usr/local/', '/usr/bin/']
/** The child's whole environment. */
export const GATE_RENDER_ENV: Readonly<Record<string, string>> = { PATH: '/usr/bin:/bin' }
const STDERR_LOG_MAX = 500

/** The gate's own refusal codes (render_block); anything else in an ok:false line is bad_output. */
export const GATE_REFUSAL_CODES = ['bad_payload', 'unknown_op', 'bad_key', 'not_gated', 'internal'] as const
export type GateRefusalCode = typeof GATE_REFUSAL_CODES[number]
/** The renderer's own failures. */
export type GateRendererCode = 'unavailable' | 'timeout' | 'too_large' | 'busy' | 'bad_output'
export interface GateRenderOk { ok: true; category: string; anchor: string; block: string; canon: string; public: boolean }
export type GateRenderResult = GateRenderOk | { ok: false; code: GateRefusalCode | GateRendererCode }
export type GateRenderer = (payload: string, requester: string) => Promise<GateRenderResult>

function executable(p: string): boolean {
  try { accessSync(p, constants.X_OK); return true } catch { return false }
}

/** The interpreter gate-run.sh would pick (see the head of this file), or null. The options are for the tests. */
export function resolveGatePython(opts: { recordFile?: string; candidates?: readonly string[]; trustedPrefixes?: readonly string[] } = {}): string | null {
  const recordFile = opts.recordFile ?? HOOK_PYTHON_PATH
  const trusted = opts.trustedPrefixes ?? GATE_PYTHON_TRUSTED_PREFIXES
  let recorded = ''
  // the launcher's `IFS= read -r r`: the first line, as it is
  try { recorded = readFileSync(recordFile, 'utf-8').split('\n')[0] } catch { /* missing or unreadable: the candidates */ }
  if (isAbsolute(recorded) && executable(recorded)) {
    let real = ''
    try { real = realpathSync(recorded) } catch { /* vanished in between: the candidates */ }
    if (real && trusted.some((prefix) => real.startsWith(prefix))) return recorded
  }
  for (const c of opts.candidates ?? GATE_PYTHON_CANDIDATES) if (executable(c)) return c
  return null
}

let pythonOverride: string | null = null
let gatePathOverride: string | null = null
/** Test seam: the interpreter path, used as given (no resolution, no prefix rule); null restores the resolution. */
export function _setGatePythonForTest(path: string | null): void { pythonOverride = path }
/** Test seam: the gate script the renderer starts; null restores the install's own. */
export function _setGatePathForTest(path: string | null): void { gatePathOverride = path }
function gatePath(): string { return gatePathOverride ?? join(PROJECT_ROOT, 'scripts', 'hooks', 'calendar-invite-gate.py') }
function gatePython(): string | null { return pythonOverride ?? resolveGatePython() }

const ANCHOR_RE = /^[0-9a-f]{64}$/

/** The one line the gate printed, read strictly: a wrong shape is bad_output, never a pass. */
export function parseGateRenderLine(stdout: string): GateRenderResult {
  if (!stdout.endsWith('\n') || stdout.indexOf('\n') !== stdout.length - 1) return { ok: false, code: 'bad_output' }
  let v: unknown
  try { v = JSON.parse(stdout) } catch { return { ok: false, code: 'bad_output' } }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return { ok: false, code: 'bad_output' }
  const o = v as Record<string, unknown>
  if (o.ok === true) {
    if (typeof o.category !== 'string' || typeof o.anchor !== 'string' || !ANCHOR_RE.test(o.anchor) || typeof o.block !== 'string'
      || typeof o.canon !== 'string' || typeof o.public !== 'boolean') return { ok: false, code: 'bad_output' }
    return { ok: true, category: o.category, anchor: o.anchor, block: o.block, canon: o.canon, public: o.public }
  }
  if (o.ok === false && typeof o.code === 'string' && (GATE_REFUSAL_CODES as readonly string[]).includes(o.code)) {
    return { ok: false, code: o.code as GateRefusalCode }
  }
  return { ok: false, code: 'bad_output' }
}

let running = 0
const runningFor = new Set<string>()

/** Runs the gate's --render-block on one payload. Never throws, never blocks: spawn, not spawnSync. */
async function runGateRender(payload: string, requester: string): Promise<GateRenderResult> {
  const input = Buffer.from(payload, 'utf8')
  if (input.length > GATE_PAYLOAD_MAX_BYTES) return { ok: false, code: 'too_large' }
  if (running >= GATE_RENDER_MAX_CONCURRENT || runningFor.has(requester)) return { ok: false, code: 'busy' }
  const python = gatePython()
  if (!python) {
    logger.error('gate render: no python3 interpreter (store/.hook-python or the system locations); a gate-shaped request cannot be checked, restart the dashboard')
    return { ok: false, code: 'unavailable' }
  }
  running++
  runningFor.add(requester)
  try {
    return await new Promise<GateRenderResult>((resolve) => {
      let done = false
      const finish = (r: GateRenderResult): void => { if (!done) { done = true; resolve(r) } }
      let child
      try {
        child = spawn(python, ['-I', '-S', '-X', 'utf8', gatePath(), '--render-block'], {
          env: { ...GATE_RENDER_ENV }, cwd: PROJECT_ROOT, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
        })
      } catch (err) {
        logger.error({ python, err: err instanceof Error ? err.message : String(err) }, 'gate render: the interpreter could not be started')
        finish({ ok: false, code: 'unavailable' })
        return
      }
      let timedOut = false
      let tooLarge = false
      // Answered at the kill, not at 'close': a process the gate left behind would hold the pipes open past it.
      const stop = (code: 'timeout' | 'too_large'): void => {
        child.kill('SIGKILL')
        child.stdout?.destroy()
        child.stderr?.destroy()
        logger.warn({ python }, code === 'timeout' ? 'gate render: timed out, killed' : 'gate render: the output passed the cap, killed')
        finish({ ok: false, code })
      }
      const timer = setTimeout(() => { timedOut = true; stop('timeout') }, GATE_RENDER_TIMEOUT_MS)
      const out: Buffer[] = []
      let outSize = 0
      let err = ''
      child.stdout?.on('data', (chunk: Buffer) => {
        if (tooLarge) return
        outSize += chunk.length
        if (outSize > GATE_RENDER_MAX_OUTPUT) { tooLarge = true; clearTimeout(timer); stop('too_large'); return }
        out.push(chunk)
      })
      child.stderr?.on('data', (chunk: Buffer) => { if (err.length < STDERR_LOG_MAX) err += chunk.toString('utf8') })
      child.on('error', (e) => {
        clearTimeout(timer)
        logger.error({ python, err: e.message }, 'gate render: the interpreter could not be started')
        finish({ ok: false, code: 'unavailable' })
      })
      child.on('close', (code, signal) => {
        clearTimeout(timer)
        if (err) logger.warn({ python, stderr: err.slice(0, STDERR_LOG_MAX) }, 'gate render: the gate wrote to stderr')
        if (timedOut || tooLarge) return  // answered at the kill
        if (code !== 0 || signal !== null) { logger.warn({ python, code, signal }, 'gate render: the gate did not exit 0'); finish({ ok: false, code: 'bad_output' }); return }
        const r = parseGateRenderLine(Buffer.concat(out).toString('utf8'))
        if (!r.ok && r.code === 'bad_output') logger.warn({ python }, 'gate render: the gate\'s line is not the --render-block form')
        finish(r)
      })
      child.stdin?.on('error', () => { /* the gate may exit before it reads; its exit and line say what happened */ })
      child.stdin?.end(input)
    })
  } finally {
    running--
    runningFor.delete(requester)
  }
}

let rendererOverride: GateRenderer | null = null
/** Test seam (Samu 105586 S5): replaces the whole render; null restores the real one. */
export function _setGateRendererForTest(fn: GateRenderer | null): void { rendererOverride = fn }

/** The gate's verdict on one stored action_payload, filed by [requester] (the per-requester limit's key). */
export function renderGateBlock(payload: string, requester: string): Promise<GateRenderResult> {
  return (rendererOverride ?? runGateRender)(payload, requester)
}

/** At start: which interpreter the renderer would use now, and its --version, in the log. Never throws, never blocks
 *  the start (the caller does not await it); a failure is only logged. */
export function logGatePython(): Promise<void> {
  return new Promise<void>((resolve) => {
    let python: string | null = null
    try { python = resolveGatePython() } catch { /* logged below as none */ }
    if (!python) {
      logger.warn('gate render: no python3 interpreter found; gate-shaped approval requests will be refused (503 unavailable) until a restart finds one')
      resolve()
      return
    }
    try {
      const child = spawn(python, ['--version'], { env: { ...GATE_RENDER_ENV }, shell: false, stdio: ['ignore', 'pipe', 'pipe'], timeout: GATE_RENDER_TIMEOUT_MS })
      let text = ''
      const add = (c: Buffer): void => { if (text.length < 200) text += c.toString('utf8') }
      child.stdout?.on('data', add)
      child.stderr?.on('data', add)
      child.on('error', (e) => { logger.warn({ python, err: e.message }, 'gate render: the interpreter\'s --version failed'); resolve() })
      child.on('close', (code) => {
        if (code === 0) logger.info({ python, version: text.trim().slice(0, 100) }, 'gate render: python interpreter')
        else logger.warn({ python, code }, 'gate render: the interpreter\'s --version did not exit 0')
        resolve()
      })
    } catch (err) {
      logger.warn({ python, err: err instanceof Error ? err.message : String(err) }, 'gate render: the interpreter\'s --version failed')
      resolve()
    }
  })
}
