// A read-only command the gate denied, found in 337 real denials of 50 hours: `git check-ignore` only prints.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let root: string
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'false-denials-')))
  for (const d of ['.git', 'store', 'scripts/hooks', 'agents/boni']) mkdirSync(join(root, d), { recursive: true })
})
afterAll(() => { rmSync(root, { recursive: true, force: true }) })

// ROOT stands for the install; the caller is a sub-agent in its own directory
const denied = (command: string) => {
  const agent = join(root, 'agents', 'boni')
  return gateDecision('Bash', { command: command.replaceAll('ROOT', root) }, { cwd: agent, root, subAgent: true, projectDir: agent }).deny
}

describe('git check-ignore is a reader', () => {
  it('passes', () => expect(denied('cd ROOT && git check-ignore CLAUDE.md')).toBe(false))
  it('does not cover the command after it', () => expect(denied('git -C ROOT check-ignore x && git -C ROOT checkout .')).toBe(true))
})
