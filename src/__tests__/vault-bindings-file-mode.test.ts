import { describe, it, expect } from 'vitest'
import { readFileSync, writeFileSync, chmodSync, renameSync, statSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { atomicWriteFileSync } from '../web/atomic-write.js'

const here = dirname(fileURLToPath(import.meta.url))
const vaultBindingsSrc = join(here, '..', 'web', 'vault-bindings.ts')

// VAULTMODE818: the vault-binding sync rewrites credential-bearing MCP config
// files (for the user target this IS ~/.claude.json). atomicWriteFileSync
// renames a fresh tmp file over the target, so WITHOUT an explicit mode the
// result inherits the umask (0644) and silently loosens a 0600 credential file
// to group/other-readable. Every write of target.mcpFilePath goes through
// writeAgentMcpFile, which pins the mode (agent-mcp-file.test.ts measures it).
describe('VAULTMODE818: vault-bindings pins the mode on credential-bearing writes', () => {
  it('target.mcpFilePath is written only through writeAgentMcpFile', () => {
    const src = readFileSync(vaultBindingsSrc, 'utf8')
    expect(src).not.toMatch(/[wW]riteFileSync\(target\.mcpFilePath/)
    expect(src.match(/writeAgentMcpFile\(target\.mcpFilePath, /g)).toHaveLength(3)
  })

  it('atomicWriteFileSync with mode 0600 keeps a file 0600 even overwriting a 0644 one', () => {
    const path = join(tmpdir(), `vaultmode-${process.pid}-${randomBytes(4).toString('hex')}.json`)
    try {
      // Simulate an existing world-readable file the sync would overwrite.
      writeFileSync(path, '{}')
      chmodSync(path, 0o644)
      expect(statSync(path).mode & 0o777).toBe(0o644)
      atomicWriteFileSync(path, JSON.stringify({ x: 1 }), { mode: 0o600 })
      expect(statSync(path).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(path, { force: true })
    }
  })

  it('atomicWriteFileSync WITHOUT mode inherits the umask (the bug being guarded)', () => {
    const path = join(tmpdir(), `vaultmode-nomode-${process.pid}-${randomBytes(4).toString('hex')}.json`)
    // The prior 0600 is lost on rewrite because rename swaps the inode: the new
    // file's perms come from the umask, not the old target. Tie the expectation
    // to THIS process's umask (0666 & ~umask) rather than hard-coding "not 0600"
    // -- under a restrictive umask (e.g. 077) the default is itself 0600 and a
    // bare "not 0600" would falsely fail.
    const um = process.umask()
    process.umask(um) // read-only: restore immediately
    const umaskDefault = 0o666 & ~um
    try {
      writeFileSync(path, '{}')
      chmodSync(path, 0o600)
      const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`
      writeFileSync(tmp, '{"x":1}')
      renameSync(tmp, path)
      expect(statSync(path).mode & 0o777).toBe(umaskDefault)
    } finally {
      rmSync(path, { force: true })
    }
  })
})
