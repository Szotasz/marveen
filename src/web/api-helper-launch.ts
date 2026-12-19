import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { dirname } from 'node:path'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import type { ApiHelperLaunchContext } from './api-helper-reference-access.js'

/** The arguments here are the SAME shell-expanded arguments passed to Claude.
 * Unknown switches intentionally disable shortening. No auth values travel here.
 */
export function captureApiHelperLaunchContext(
  projectRoot: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, home: string,
): ApiHelperLaunchContext | undefined {
  let bypassPermissions = false
  const disallowedTools: string[] = []
  const extraSettingsPaths: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--dangerously-skip-permissions') bypassPermissions = true
    else if (arg === '--continue') continue
    else if (arg === '--model') { if (!args[++i]) return undefined }
    else if (arg === '--disallowedTools') {
      const tools = args[++i]
      if (!tools) return undefined
      disallowedTools.push(...tools.split(','))
    } else if (arg === '--settings') {
      const file = args[++i]
      if (!file || !isAbsolute(file)) return undefined
      extraSettingsPaths.push(file)
    } else {
      // Includes channels/plugins, custom setting sources, --bare, --tools,
      // permission overrides and future CLI flags whose effects are unknown.
      return undefined
    }
  }
  return {
    projectRoot, cwd, env: { ...env }, bypassPermissions, disallowedTools, extraSettingsPaths,
    configDir: env.CLAUDE_CONFIG_DIR || join(home, '.claude'),
  }
}

// Run in the pane immediately before Claude, after exports and cd. Capturing
// before importing the scaffold also avoids its dotenv loader changing evidence.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cwd = process.cwd()
  const env = { ...process.env }
  const home = homedir()
  const [name, claudeExecutable, ...args] = process.argv.slice(2)
  if (!name || !/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error('api-helper launch: invalid agent id')
  const { PROJECT_ROOT } = await import('../config.js')
  const launch = captureApiHelperLaunchContext(PROJECT_ROOT, args, cwd, env, home)
  if (launch) {
    try {
      // The SDK exposes the CLI's settings merge engine without starting a
      // session or making model calls. This includes remote-cached policy and
      // MDM/registry sources that a filesystem settings search cannot establish.
      // policyHelper is deliberately NOT executed by resolveSettings; the pure
      // access gate rejects it in any returned source, including shadowed ones.
      const { resolveSettings } = await import('@anthropic-ai/claude-agent-sdk')
      const require = createRequire(import.meta.url)
      const manifest = JSON.parse(readFileSync(join(dirname(require.resolve('@anthropic-ai/claude-agent-sdk')), 'manifest.json'), 'utf8'))
      if (typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(manifest.version)) throw new Error('unknown policy engine')
      // A newer/different native CLI may have different policy semantics. Do
      // not treat this SDK's cascade as proof for it merely because it runs.
      const actualVersion = execFileSync(claudeExecutable, ['--version'], { encoding: 'utf8', env, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\s/)[0]
      if (actualVersion !== manifest.version) throw new Error('unknown CLI policy semantics')
      launch.cliVersion = actualVersion
      launch.policyEngineVersion = manifest.version
      const resolved = await resolveSettings({ cwd })
      launch.policySettings = [...resolved.sources.map(s => s.settings as Record<string, unknown>), resolved.effective as Record<string, unknown>]
    } catch {
      // An unsupported SDK manifest, a different CLI version or a failing resolveSettings leave policySettings unset,
      // so the complete inline text is kept. A MISSING SDK also lands here, but the scaffold import below then fails
      // too (dist/agent.js imports the SDK statically), so the preflight exits non-zero before writing anything; the
      // launch group's restore script then brings the complete text back.
    }
  }
  const { ensureApiHelperSection } = await import('./agent-scaffold.js')
  ensureApiHelperSection(name, launch)
}
