import { afterAll, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir, userInfo } from 'node:os'
import { agentCanReadApiHelperReference, canReadApiHelperReference } from '../web/api-helper-reference-access.js'

const root = fs.mkdtempSync(join(tmpdir(), 'api-helper-access-'))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
const reference = join(root, 'recipe.md')
fs.writeFileSync(reference, 'Complete recipe', { mode: 0o644 })
const config = join(root, 'agent-config.json')

it('proves current access and handles an explicitly configured OS identity conservatively', () => {
  expect(canReadApiHelperReference(reference, null)).toBe(true)
  fs.writeFileSync(config, JSON.stringify({ runAsUser: userInfo().username }))
  expect(agentCanReadApiHelperReference(reference, config)).toBe(process.getuid?.() === 0)
})

it('falls back for inspection errors, even when the file exists', () => {
  const loop = join(root, 'symlink-loop')
  fs.symlinkSync(loop, loop)
  expect(canReadApiHelperReference(loop, null)).toBe(false)
  fs.mkdirSync(join(root, 'config-directory'))
  expect(agentCanReadApiHelperReference(reference, join(root, 'config-directory'))).toBe(false)
})

it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')('rejects unreadable files and non-traversable ancestors as the current identity', () => {
  const dir = join(root, 'private-ancestor')
  fs.mkdirSync(dir, { mode: 0o700 })
  const target = join(dir, 'recipe.md')
  fs.writeFileSync(target, 'Complete recipe', { mode: 0o600 })
  expect(canReadApiHelperReference(target, null)).toBe(true)
  try {
    fs.chmodSync(target, 0o000)
    expect(canReadApiHelperReference(target, null)).toBe(false)
    expect(fs.statSync(target).mode & 0o777).toBe(0)
    fs.chmodSync(target, 0o600)
    fs.chmodSync(dir, 0o600)
    expect(canReadApiHelperReference(target, null)).toBe(false)
    expect(fs.statSync(dir).mode & 0o777).toBe(0o600)
  } finally { fs.chmodSync(dir, 0o700) }
})

it('falls back when another identity cannot be assumed or does not exist', () => {
  expect(canReadApiHelperReference(reference, 'unknown-api-helper-user')).toBe(false)
  if (process.getuid?.() !== 0 && userInfo().username !== 'nobody') {
    expect(canReadApiHelperReference(reference, 'nobody')).toBe(false)
  }
})

// Real identity changes need root; no sudo rules or host account changes are required.
// This case runs on root Linux CI and skips explicitly on unprivileged workstations.
let otherUserAvailable = false
if (process.platform !== 'win32' && process.getuid?.() === 0) {
  try { otherUserAvailable = Number(execFileSync('id', ['-u', 'nobody'], { encoding: 'utf8' }).trim()) !== 0 } catch { /* unavailable */ }
}
describe.skipIf(!otherUserAvailable)('actual different OS identity (nobody)', () => {
  it('reads a public reference, rejects private ancestors/files, and leaves unrelated content untouched', () => {
    fs.chmodSync(root, 0o755)
    const docs = join(root, 'docs')
    const rules = join(docs, 'rules')
    fs.mkdirSync(rules, { recursive: true, mode: 0o755 })
    const target = join(rules, 'recipe.md')
    fs.writeFileSync(target, 'Complete recipe', { mode: 0o644 })
    const unrelated = join(docs, 'private.txt')
    fs.writeFileSync(unrelated, 'Unrelated', { mode: 0o600 })
    fs.writeFileSync(config, JSON.stringify({ runAsUser: 'nobody' }))
    expect(agentCanReadApiHelperReference(target, config)).toBe(true)
    for (const [path, privateMode, normalMode] of [[root, 0o700, 0o755], [docs, 0o700, 0o755], [docs, 0o710, 0o755], [rules, 0o700, 0o755], [target, 0o600, 0o644]] as const) {
      fs.chmodSync(path, privateMode)
      expect(agentCanReadApiHelperReference(target, config)).toBe(false)
      expect(fs.statSync(path).mode & 0o777).toBe(privateMode)
      fs.chmodSync(path, normalMode)
    }
    expect(fs.statSync(unrelated).mode & 0o777).toBe(0o600)
    expect(fs.readFileSync(unrelated, 'utf8')).toBe('Unrelated')
  })
})
