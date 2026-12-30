import fs from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export function ownerWordsPaths(configRoot, durable, existing) {
  const canonical = p => { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }
  const target = canonical(durable)
  const remaining = existing.filter(p => canonical(p) !== target)
  const skip = message => { process.stderr.write(`owner-words: ${message}; durable copy skipped\n`); return remaining }
  try {
    try { fs.lstatSync(durable) } catch (error) { if (error.code === 'ENOENT') return remaining; throw error }
    for (const file of ['.claude-plugin/plugin.json', 'hooks/hooks.json', 'hooks/register.ts']) {
      if (!fs.statSync(path.join(durable, file)).isFile()) return skip('plugin file missing')
    }
    if (JSON.parse(fs.readFileSync(path.join(durable, '.claude-plugin/plugin.json'), 'utf8')).name !== 'owner-words') return skip('invalid manifest')
    const mods = path.join(configRoot, 'dev-mods')
    let sessions
    try { sessions = fs.readdirSync(mods, { withFileTypes: true }) }
    catch (error) { if (error.code === 'ENOENT') return [...remaining, durable]; throw error }
    for (const session of sessions) {
      if (session.isSymbolicLink()) return skip('ambiguous legacy session')
      if (!session.isDirectory()) continue
      const old = path.join(mods, session.name, 'owner-words')
      let stat
      try { stat = fs.lstatSync(old) } catch (error) { if (error.code === 'ENOENT') continue; throw error }
      if (stat.isSymbolicLink()) return skip('ambiguous legacy copy')
      if (!stat.isDirectory()) continue
      const manifest = JSON.parse(fs.readFileSync(path.join(old, '.claude-plugin/plugin.json'), 'utf8'))
      if (manifest.name !== 'owner-words') continue
      const backup = path.join(configRoot, 'owner-words-backup')
      fs.mkdirSync(backup, { recursive: true, mode: 0o700 })
      if (fs.lstatSync(backup).isSymbolicLink()) return skip('ambiguous backup directory')
      const slot = fs.mkdtempSync(path.join(backup, `${new Date().toISOString().replace(/[:.]/g, '-')}-`))
      fs.renameSync(old, path.join(slot, 'owner-words'))
      process.stderr.write('owner-words: legacy copy moved to backup\n')
    }
    return [...remaining, durable]
  } catch { return skip('plugin validation or legacy move failed') }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = process.argv[2]
  const configRoot = process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude')
  const existing = (process.env.CLAUDE_CODE_PLUGIN_DIRS || '').split(':').filter(Boolean)
  const durable = process.env.OWNER_WORDS_PLUGIN_DIR || path.join(homedir(), '.config', 'marveen', 'owner-words')
  process.stdout.write(ownerWordsPaths(configRoot, durable, existing).join(':'))
}
