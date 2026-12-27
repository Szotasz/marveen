// A web login done by a program instead of the agent's browser. The entry's owner names ONE local Python script by its
// full path and sha256 (vault_web_logins.program). The server checks the script, runs the checked bytes itself, and
// hands it the username and the password as two lines on stdin. The caller learns the outcome only: nothing the program
// prints is read, logged or returned.
//
// Off unless VAULT_PROGRAM_LOGIN is on: an install that never needs it gets no new way to run a program from the
// dashboard.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, normalize } from 'node:path'
import { getEffectiveSettingValue } from '../settings-store.js'

export interface LoginProgram {
  /** Full path of a Python script: a regular file of the server's user that nobody else can write. */
  path: string
  sha256: string
  args: string[]
  /** The exit code that means "the site refused the password". */
  wrongCode: number
  /** The exit code that promises the password was never sent. Any other failure locks the entry. Never 1 or 2: a crashed
   *  or wrongly started Python program ends with those by itself. */
  notSentCode: number
}

const PYTHON = '/usr/bin/python3'
const PROGRAM_MAX_BYTES = 5 * 1024 * 1024
/** Every character Python's str.splitlines() splits on, and NUL: the program reads exactly two lines. */
const LINE_BREAK_RE = /[\0\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/

export function programLoginEnabled(): boolean {
  try { return String(getEffectiveSettingValue('VAULT_PROGRAM_LOGIN')).trim() === 'on' } catch { return false }
}

const isFailureCode = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 125

/** The program an owner's input or a stored row describes, or null when it is not a valid one. */
export function normalizeLoginProgram(v: unknown): LoginProgram | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null
  const { path, sha256, args, wrongCode, notSentCode, ...rest } = v as Record<string, unknown>
  if (Object.keys(rest).length > 0) return null
  if (typeof path !== 'string' || path.length > 1024 || path.includes('\0') || !isAbsolute(path) || normalize(path) !== path) return null
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return null
  if (!Array.isArray(args) || args.length > 16 || !args.every((a) => typeof a === 'string' && /^[\x20-\x7e]{1,200}$/.test(a))) return null
  if (!isFailureCode(wrongCode) || !isFailureCode(notSentCode) || wrongCode === notSentCode || notSentCode <= 2) return null
  return { path, sha256, args: args as string[], wrongCode, notSentCode }
}

export function parseLoginProgram(raw: string | null | undefined): LoginProgram | null {
  if (!raw) return null
  try { return normalizeLoginProgram(JSON.parse(raw)) } catch { return null }
}

/** The script's bytes when the file is what the entry says, else null. The file is opened once: what is checked here is
 *  what runs. */
export function readCheckedProgram(p: LoginProgram): Buffer | null {
  let fd: number
  // O_NONBLOCK: a named pipe put in the file's place must not hang the server.
  try { fd = openSync(p.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) } catch { return null }
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.uid !== process.getuid?.() || (st.mode & 0o022) !== 0 || st.size > PROGRAM_MAX_BYTES) return null
    const bytes = readFileSync(fd)
    return createHash('sha256').update(bytes).digest('hex') === p.sha256 ? bytes : null
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

/** Whether the value can be one line of the program's stdin. */
export function isOneLine(value: string): boolean {
  return value.length > 0 && !LINE_BREAK_RE.test(value)
}

export interface ProgramRun {
  /** False: the process did not start, so it cannot have seen the password. */
  started: boolean
  /** Null when it did not exit by itself (a timeout or a signal). */
  code: number | null
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Kills the program's whole process group and waits until it is gone (5 seconds at most). */
async function endGroup(pid: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try { process.kill(-pid, 'SIGKILL') } catch { return }
    await sleep(50)
  }
}

/** Runs the checked bytes from a private copy that is removed on every way out. */
export async function runLoginProgram(program: LoginProgram, bytes: Buffer, username: string, password: string, timeoutMs: number): Promise<ProgramRun> {
  let dir: string | null = null
  let handedOver = false
  try {
    dir = mkdtempSync(join(tmpdir(), 'program-login-'))
    const copy = join(dir, 'program.py')
    writeFileSync(copy, bytes, { mode: 0o600, flag: 'wx' })
    // -I: no PYTHON* variables, no user site, no script folder on the import path. The environment is HOME alone.
    const child = spawn(PYTHON, ['-I', '-B', '-X', 'utf8', copy, ...program.args], {
      cwd: dir,
      env: { HOME: homedir() },
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
    })
    const ended = new Promise<ProgramRun>((resolve) => {
      child.once('error', () => { if (child.pid === undefined) resolve({ started: false, code: null }) })
      child.once('exit', (code) => resolve({ started: true, code }))
    })
    if (child.pid === undefined) return await ended
    // A program that exits without reading its stdin is judged by its exit code.
    child.stdin.on('error', () => {})
    handedOver = true
    child.stdin.end(`${username}\n${password}\n`)
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs) })
    const run = await Promise.race([ended, late])
    clearTimeout(timer)
    if (run) return run
    await endGroup(child.pid)
    return { started: true, code: null }
  } catch {
    return { started: handedOver, code: null }
  } finally {
    // The copy holds no secret: a failed removal must not hide how the login ended.
    if (dir) try { rmSync(dir, { recursive: true, force: true }) } catch { /* left for the system's own cleanup */ }
  }
}
