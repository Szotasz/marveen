import { describe, expect, it } from 'vitest'
import { buildMainSessionRespawnCmd } from '../web/channel-monitor.js'
import { mainConfigDecisionForTest } from '../web/main-config-decision.js'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const repo = join(dirname(fileURLToPath(import.meta.url)), '../..')

describe('owner-words on dashboard respawn', () => {
  for (const continueSession of [false, true]) {
    it(`prepares the main pane before ${continueSession ? 'continue' : 'fresh'} launch`, () => {
      const cmd = buildMainSessionRespawnCmd({
        claudePath: '/test/claude', pluginId: 'telegram@test', model: '',
        config: mainConfigDecisionForTest(), continueSession,
        channelStateEnv: { name: 'TELEGRAM_STATE_DIR', dir: '/test/state' },
      })
      expect(cmd).toContain('owner-words-env.sh')
      expect(cmd.indexOf('owner-words-env.sh')).toBeLessThan(cmd.indexOf('/test/claude'))
      expect(cmd.includes('--continue')).toBe(continueSession)
    })
  }
})

describe('isolated dashboard pane commands', () => {
  for (const shell of ['bash', 'sh']) for (const continueSession of [false, true]) for (const useOverride of [false, true]) {
    it(`executes the preparation once in ${shell} for ${continueSession ? 'continue' : 'fresh'} with ${useOverride ? 'configured' : 'default'} location`, () => {
      const root = mkdtempSync(join(tmpdir(), 'ow-dashboard-'))
      const config = join(root, 'config'), old = join(config, 'dev-mods', 's', 'owner-words')
      const durable = useOverride ? join(root, 'plugins', 'owner-words') : join(root, '.config', 'marveen', 'owner-words')
      for (const p of ['scripts', 'store', 'config', 'state', 'plugins/owner-words/.claude-plugin', 'plugins/owner-words/hooks', 'config/dev-mods/s/owner-words/.claude-plugin']) mkdirSync(join(root, p), { recursive: true })
      mkdirSync(join(durable, '.claude-plugin'), { recursive: true }); mkdirSync(join(durable, 'hooks'), { recursive: true })
      for (const f of ['owner-words-env.sh', 'owner-words-launch.mjs']) copyFileSync(join(repo, 'scripts', f), join(root, 'scripts', f))
      const manifest = JSON.stringify({ name: 'owner-words' })
      writeFileSync(join(durable, '.claude-plugin/plugin.json'), manifest)
      writeFileSync(join(durable, 'hooks/hooks.json'), '{}'); writeFileSync(join(durable, 'hooks/register.ts'), '// fake')
      writeFileSync(join(old, '.claude-plugin/plugin.json'), manifest)
      const fake = join(root, 'claude')
      writeFileSync(fake, '#!/bin/sh\nprintf "%s\\n%s" "$CLAUDE_CODE_PLUGIN_DIRS" "$*" > "$PROBE_ROOT/result"\n', { mode: 0o700 })
      const cmd = buildMainSessionRespawnCmd({ claudePath: fake, pluginId: 'telegram@test', model: '', config: mainConfigDecisionForTest(), continueSession, channelStateEnv: { name: 'TELEGRAM_STATE_DIR', dir: join(root, 'state') } }).replaceAll(repo, root)
      execFileSync(shell, ['-c', cmd], { timeout: 10000, env: { PATH: '/usr/bin:/bin', HOME: root, CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_PLUGIN_DIRS: '/observer', ...(useOverride ? { OWNER_WORDS_PLUGIN_DIR: durable } : {}), PROBE_ROOT: root } })
      const [plugins, args] = readFileSync(join(root, 'result'), 'utf8').split('\n')
      expect(plugins).toBe(`/observer:${durable}`)
      expect(args.includes('--continue')).toBe(continueSession)
      expect(existsSync(old)).toBe(false)
    })
  }
})
