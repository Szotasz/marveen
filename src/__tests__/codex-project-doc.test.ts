import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CODEX_PROJECT_DOC_MAX_BYTES,
  CODEX_PROJECT_DOC_FALLBACK_FILENAMES,
  assertCodexSeatConfigCompatible,
  renderCodexConfig,
  renderCodexOverrides,
} from '../web/agent-engine.js'

const WORKSPACE = '/tmp/marveen-project-doc-ws'
const RELAY = { profile: 'relay' as const, codexHome: '/tmp/marveen-project-doc-home', agentName: 'project-doc-agent' }
const SERVERS = { 'marveen-dashboard': { command: 'node' } }
const cleanup: string[] = []

afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('PROJDOC1123 Codex project docs', () => {
  it.each([{ profile: 'full-access' as const }, RELAY])('renders project-doc overrides once after trust and before MCP ($profile)', opts => {
    const lines = renderCodexOverrides(WORKSPACE, SERVERS, opts)
    const trustLine = `projects.${WORKSPACE}.trust_level="trusted"`
    expect(lines).toContain(trustLine)
    const trustIndex = lines.indexOf(trustLine)
    const mcpIndex = lines.findIndex(line => line.startsWith('mcp_servers.'))
    expect(mcpIndex).toBeGreaterThan(trustIndex)
    for (const line of ['project_doc_max_bytes=262144', 'project_doc_fallback_filenames=["CLAUDE.md"]']) {
      expect(lines).toContain(line)
      expect(lines.filter(value => value === line)).toHaveLength(1)
      expect(lines.indexOf(line)).toBeGreaterThan(trustIndex)
      expect(lines.indexOf(line)).toBeLessThan(mcpIndex)
    }
  })

  it.each([{ profile: 'full-access' as const }, RELAY])('renders project-doc config keys once at top level ($profile)', opts => {
    const lines = renderCodexConfig(WORKSPACE, SERVERS, opts).split('\n')
    const firstTable = lines.findIndex(line => line.startsWith('['))
    expect(firstTable).toBeGreaterThan(0)
    const approvalIndex = lines.findIndex(line => line.startsWith('approval_policy = '))
    for (const [offset, line] of ['project_doc_max_bytes = 262144', 'project_doc_fallback_filenames = ["CLAUDE.md"]'].entries()) {
      expect(lines).toContain(line)
      expect(lines.filter(value => value === line)).toHaveLength(1)
      expect(lines[approvalIndex + offset + 1]).toBe(line)
      expect(lines.indexOf(line)).toBeLessThan(firstTable)
    }
  })

  it('accepts the rendered relay seat config with the new top-level keys', () => {
    // Same isolated root and sibling seat-home layout as codex-relay-r1.test.ts.
    const root = mkdtempSync(join(tmpdir(), 'codex-project-doc-'))
    cleanup.push(root)
    mkdirSync(join(root, '.git'))
    const workspace = join(root, 'ws')
    const home = join(root, 'seat-home')
    mkdirSync(workspace)
    mkdirSync(home)
    const opts = { ...RELAY, codexHome: home }
    const config = renderCodexConfig(workspace, SERVERS, opts)
    expect(config.split('\n')).toContain('project_doc_max_bytes = 262144')
    expect(config.split('\n')).toContain('project_doc_fallback_filenames = ["CLAUDE.md"]')
    writeFileSync(join(home, 'config.toml'), config)
    expect(() => assertCodexSeatConfigCompatible(home, workspace, 'seat', opts)).not.toThrow()
  })

  it('exports the measured project-doc settings', () => {
    expect(CODEX_PROJECT_DOC_MAX_BYTES).toBe(262144)
    expect(CODEX_PROJECT_DOC_FALLBACK_FILENAMES).toEqual(['CLAUDE.md'])
  })
})
