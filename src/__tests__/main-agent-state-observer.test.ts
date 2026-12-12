// MAINSTATEOBS1212: the main agent's opt-in agent-state-observer. scripts/main-agent-state-observer.mjs is run for
// real in a throwaway project root whose dist/ holds the REAL state-observer.ts and claude-cli-support.ts transpiled
// (only config.js is a stub), so the helper's output is the product's own text. The channels.sh half is pinned by
// reading the script, as the other channels.sh binding tests do.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import ts from 'typescript'

const ROOT = join(__dirname, '..', '..')
let proj: string

function transpile(from: string, to: string): void {
  const out = ts.transpileModule(readFileSync(join(ROOT, from), 'utf-8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText
  writeFileSync(to, out)
}

beforeAll(() => {
  proj = mkdtempSync(join(tmpdir(), 'mainobs-'))
  mkdirSync(join(proj, 'scripts'), { recursive: true })
  mkdirSync(join(proj, 'dist', 'web'), { recursive: true })
  writeFileSync(join(proj, 'package.json'), '{"type":"module"}')
  writeFileSync(join(proj, 'scripts', 'main-agent-state-observer.mjs'), readFileSync(join(ROOT, 'scripts', 'main-agent-state-observer.mjs')))
  transpile('src/web/state-observer.ts', join(proj, 'dist', 'web', 'state-observer.js'))
  transpile('src/claude-cli-support.ts', join(proj, 'dist', 'claude-cli-support.js'))
  writeFileSync(join(proj, 'dist', 'config.js'), `export const PROJECT_ROOT = ${JSON.stringify(proj)}\nexport const STORE_DIR = ${JSON.stringify(join(proj, 'store'))}\n`)
})
afterAll(() => { rmSync(proj, { recursive: true, force: true }) })

function run(args: string[], env: Record<string, string | undefined>) {
  const e: Record<string, string | undefined> = { ...process.env, MARVEEN_CONTRACT_FD: '3', ...env }
  for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k]
  const r = spawnSync(process.execPath, [join(proj, 'scripts', 'main-agent-state-observer.mjs'), ...args], {
    env: e as NodeJS.ProcessEnv, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
  })
  return { status: r.status, fd3: String(r.output[3] ?? ''), stderr: String(r.output[2] ?? '') }
}

describe('main-agent-state-observer.mjs', () => {
  it('on, CLI above the floor: prints the sub-agent prefix for the main agent id on fd 3', () => {
    const r = run(['1', 'marveen'], { MARVEEN_CLAUDE_CLI_VERSION: '2.1.300' })
    expect(r.status, r.stderr).toBe(0)
    expect(r.fd3).toBe(
      `export CLAUDE_CODE_PLUGIN_DIRS='${proj}/plugins/agent-state-observer' MARVEEN_AGENT_ID='marveen' MARVEEN_STATE_OBSERVER_DIR='${proj}/store/mod-state' && `,
    )
  })

  it('the floor itself loads, one patch below does not', () => {
    expect(run(['1', 'm'], { MARVEEN_CLAUDE_CLI_VERSION: '2.1.287' }).fd3).toContain('CLAUDE_CODE_PLUGIN_DIRS=')
    const below = run(['1', 'm'], { MARVEEN_CLAUDE_CLI_VERSION: '2.1.286' })
    expect(below.status).toBe(0)
    expect(below.fd3).toBe('')
    expect(below.stderr).toMatch(/below 2\.1\.287/)
  })

  it('flag off (unset, empty, 0, true): nothing, exit 0', () => {
    for (const flag of [undefined, '', '0', 'true']) {
      const r = run(flag === undefined ? [] : [flag, 'marveen'], { MARVEEN_CLAUDE_CLI_VERSION: '2.1.300' })
      expect(r.status, String(flag)).toBe(0)
      expect(r.fd3, String(flag)).toBe('')
    }
  })

  it('unmeasurable CLI (empty override, no binary, a binary that fails): nothing, exit 0', () => {
    expect(run(['1', 'marveen'], { MARVEEN_CLAUDE_CLI_VERSION: '' }).fd3).toBe('')
    expect(run(['1', 'marveen'], { MARVEEN_CLAUDE_CLI_VERSION: undefined }).fd3).toBe('')
    const r = run(['1', 'marveen', '/nonexistent/claude'], { MARVEEN_CLAUDE_CLI_VERSION: undefined })
    expect(r.status).toBe(0)
    expect(r.fd3).toBe('')
  })

  it('probes the binary it is given when no override is set', () => {
    const bin = join(proj, 'fake-claude')
    writeFileSync(bin, '#!/bin/sh\necho "2.1.310 (Claude Code)"\n', { mode: 0o755 })
    expect(run(['1', 'marveen', bin], { MARVEEN_CLAUDE_CLI_VERSION: undefined }).fd3).toContain("MARVEEN_AGENT_ID='marveen'")
  })

  it('a missing dist degrades to nothing, exit 0', () => {
    const bare = mkdtempSync(join(tmpdir(), 'mainobs-bare-'))
    try {
      mkdirSync(join(bare, 'scripts'), { recursive: true })
      writeFileSync(join(bare, 'package.json'), '{"type":"module"}')
      writeFileSync(join(bare, 'scripts', 'main-agent-state-observer.mjs'), readFileSync(join(ROOT, 'scripts', 'main-agent-state-observer.mjs')))
      const r = spawnSync(process.execPath, [join(bare, 'scripts', 'main-agent-state-observer.mjs'), '1', 'marveen'], {
        env: { ...process.env, MARVEEN_CONTRACT_FD: '3', MARVEEN_CLAUDE_CLI_VERSION: '2.1.300' }, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      })
      expect(r.status).toBe(0)
      expect(String(r.output[3] ?? '')).toBe('')
      expect(String(r.output[2] ?? '')).toMatch(/dist module load failed/)
    } finally { rmSync(bare, { recursive: true, force: true }) }
  })

  it('quotes a hostile agent id into one inert word', () => {
    const r = run(['1', "a'; touch /tmp/pwned; echo '"], { MARVEEN_CLAUDE_CLI_VERSION: '2.1.300' })
    expect(r.fd3).toContain(`MARVEEN_AGENT_ID='a'\\''; touch /tmp/pwned; echo '\\'''`)
  })
})

describe('scripts/channels.sh binding', () => {
  const SRC = readFileSync(join(ROOT, 'scripts', 'channels.sh'), 'utf-8')

  it('reads the opt-in from .env and compares it to the literal 1', () => {
    expect(SRC).toMatch(/MAIN_AGENT_STATE_OBSERVER="\$\(grep -E '\^MAIN_AGENT_STATE_OBSERVER=' "\$INSTALL_DIR\/\.env"/)
    expect(SRC).toContain('if [ "$MAIN_AGENT_STATE_OBSERVER" = "1" ]; then')
  })

  it('starts empty and calls the helper only inside that branch', () => {
    const decl = SRC.indexOf('STATE_OBSERVER_ENV=""')
    const gate = SRC.indexOf('if [ "$MAIN_AGENT_STATE_OBSERVER" = "1" ]; then')
    const call = SRC.indexOf('main-agent-state-observer.mjs" "$MAIN_AGENT_STATE_OBSERVER"')
    expect(decl).toBeGreaterThan(0)
    expect(gate).toBeGreaterThan(decl)
    expect(call).toBeGreaterThan(gate)
  })

  it('folds the prefix into STATE_DIR_ENV, so BOTH main launch commands carry it and stay byte-identical to what the source pins expect', () => {
    expect(SRC).toContain('STATE_DIR_ENV="${STATE_DIR_ENV}${STATE_OBSERVER_ENV}"')
    const lines = SRC.split('\n').filter((l) => l.includes('$CLAUDE --dangerously-skip-permissions${EXTRA_SETTINGS_FLAG}'))
    expect(lines).toHaveLength(2)
    for (const l of lines) expect(l).toContain('${STATE_DIR_ENV}${MCP_BATCH_ENV}')
    // the fold comes after the helper call and before the first launch command
    expect(SRC.indexOf('STATE_DIR_ENV="${STATE_DIR_ENV}${STATE_OBSERVER_ENV}"')).toBeGreaterThan(SRC.indexOf('main-agent-state-observer.mjs" "$MAIN_AGENT_STATE_OBSERVER"'))
    expect(SRC.indexOf('STATE_DIR_ENV="${STATE_DIR_ENV}${STATE_OBSERVER_ENV}"')).toBeLessThan(SRC.indexOf('$CLAUDE --dangerously-skip-permissions${EXTRA_SETTINGS_FLAG}'))
  })

  it('accepts only a single line of the exact export shape, otherwise the prefix stays empty', () => {
    expect(SRC).toContain('"export CLAUDE_CODE_PLUGIN_DIRS="*" && ")')
  })
})
