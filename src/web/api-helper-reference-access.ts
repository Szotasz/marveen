import { constants, closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** A successful open checks the whole path, including ancestors, symlinks and ACLs.
 * Mode bits alone cannot prove access. Never widen permissions to make a pointer work.
 */
export function canReadApiHelperReference(reference: string, runAsUser: string | null): boolean {
  try {
    if (runAsUser === null) {
      const fd = openSync(reference, constants.O_RDONLY | constants.O_NONBLOCK)
      try {
        if (!fstatSync(fd).isFile()) return false
        readFileSync(fd)
        return true
      } finally { closeSync(fd) }
    }
    // Even a named current user may launch with different supplementary groups.
    // Without the ability to assume the target's full credentials, access is unknown.
    // Do not infer it from the dashboard user's access or retain its supplementary groups.
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(runAsUser) || process.getuid?.() !== 0) return false
    execFileSync(process.execPath, ['-e', `
      const { execFileSync } = require('node:child_process');
      const fs = require('node:fs');
      const [user, path] = process.argv.slice(1);
      const uidText = execFileSync('id', ['-u', user], { encoding: 'utf8' }).trim();
      const gidText = execFileSync('id', ['-g', user], { encoding: 'utf8' }).trim();
      if (!/^[0-9]+$/.test(uidText) || !/^[0-9]+$/.test(gidText)) process.exit(1);
      const uid = Number(uidText);
      const gid = Number(gidText);
      if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(gid)) process.exit(1);
      process.initgroups(user, gid);
      process.setgid(gid);
      process.setuid(uid);
      const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      if (!fs.fstatSync(fd).isFile()) process.exit(1);
      fs.readFileSync(fd);
      fs.closeSync(fd);
    `, runAsUser, reference], { env: { PATH: '/usr/bin:/bin' }, stdio: 'ignore', timeout: 3000 })
    return true
  } catch { return false }
}

type JsonObjectRead =
  | { status: 'ok'; value: Record<string, unknown> }
  | { status: 'missing' }
  | { status: 'invalid' }

function readStrictJsonObject(filePath: string): JsonObjectRead {
  try {
    const lst = lstatSync(filePath)
    if (!lst.isFile() && !lst.isSymbolicLink()) return { status: 'invalid' }
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { status: 'missing' } : { status: 'invalid' }
  }
  let raw: string
  try {
    const fd = openSync(filePath, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      if (!fstatSync(fd).isFile()) return { status: 'invalid' }
      raw = readFileSync(fd, 'utf8')
    } finally { closeSync(fd) }
  } catch {
    return { status: 'invalid' }
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { status: 'invalid' }
    return { status: 'ok', value: parsed as Record<string, unknown> }
  } catch {
    return { status: 'invalid' }
  }
}

function parseRunAsUser(config: Record<string, unknown>): { ok: true; user: string | null } | { ok: false } {
  const raw = config.runAsUser
  if (raw !== undefined && raw !== null && typeof raw !== 'string') return { ok: false }
  const user = typeof raw === 'string' ? raw.trim() : ''
  if (user && !/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) return { ok: false }
  return { ok: true, user: user || null }
}

/** Inspect strictly here: the launch resolver intentionally treats malformed/unreadable
 * config as defaults, which is not sufficient evidence for shortening instructions.
 */
export function agentCanReadApiHelperReference(reference: string, configPath: string | null, launch?: ApiHelperLaunchContext): boolean {
  try {
    if (!launch || !launchAllowsRead(reference, launch)) return false
    let config: Record<string, unknown> = {}
    if (configPath !== null) {
      const read = readStrictJsonObject(configPath)
      if (read.status === 'invalid') return false
      if (read.status === 'ok') config = read.value
    }
    // A local filesystem check says nothing about a remote agent's filesystem.
    if (config.remoteHost || config.remoteWorkdir) return false
    if (config.engine !== undefined && config.engine !== 'claude') return false
    for (const key of ['claudePlan', 'plan', 'configDir', 'settings', 'settingsPath', 'settingsFile', 'extraSettings', 'claudeArgs', 'extraArgs', 'cliArgs']) {
      if (hasConfigValue(config[key])) return false
    }
    for (const key of ['settingSources', 'settingsSources', 'settingsSource', 'claudeMdExcludes']) {
      if (config[key] !== undefined && config[key] !== null) return false
    }
    if (config.isolatedConfig !== undefined && config.isolatedConfig !== null && config.isolatedConfig !== true) return false
    if (hasConfigValue(config.claudeConfigDir) && (typeof config.claudeConfigDir !== 'string' || resolve(config.claudeConfigDir) !== resolve(launch.configDir))) return false
    for (const key of ['workingDir', 'workDir', 'workdir', 'cwd']) {
      if (hasConfigValue(config[key]) && (typeof config[key] !== 'string' || !isAbsolute(config[key]) || realpathSync(config[key]) !== realpathSync(launch.cwd))) return false
    }
    const parsedUser = parseRunAsUser(config)
    if (!parsedUser.ok) return false
    return canReadApiHelperReference(reference, parsedUser.user)
  } catch { return false }
}

/** Captured in the launch shell, AFTER cd, config-dir selection and env exports.
 * A dashboard-process environment or an agent-config.json is not this evidence.
 * Only the small bypass-permissions launch path is currently supported. Strict,
 * remote and other engines keep their existing complete instructions.
 */
export interface ApiHelperLaunchContext {
  projectRoot: string
  cwd: string
  configDir: string
  env: NodeJS.ProcessEnv
  bypassPermissions: boolean
  disallowedTools: readonly string[]
  extraSettingsPaths: readonly string[]
  managedSettingsPaths?: readonly string[]
  /** CLI settings cascade, including remote-cached/MDM policy, resolved in the
   * launch process by the SDK's CLI merge engine. Missing evidence is unsafe. */
  policySettings?: readonly Record<string, unknown>[]
  cliVersion?: string
  policyEngineVersion?: string
}

function readRuleMayMatch(rule: string, target: string, launch: ApiHelperLaunchContext): boolean {
  // N5: an MCP rule names a server tool, never a built-in. Server names may
  // hold '-', so the earlier simple-name test did not cover them.
  if (/^mcp__[A-Za-z0-9_-]+(?:__[A-Za-z0-9_*-]*)?$/.test(rule)) return false
  const tool = rule.split('(')[0]
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(tool) && tool !== 'Read') return false
  if (tool !== 'Read' || rule === 'Read') return true
  if (!rule.endsWith(')')) return true
  const pattern = rule.slice(5, -1)
  // A leading '!' negates the whole glob, and extglob, classes and '?'
  // make the last segment prove nothing: the whole-pattern guard decides first.
  // Any parenthesis, well-formed extglob such as '@(a|b)' or a malformed group,
  // is checked on the whole pattern before the last segment: a literal tail like
  // '@(docs|reference)/never-match' says nothing about the components before it.
  if (!pattern || pattern === '*' || /[{}\[\]!?\\()]/.test(pattern)) return true
  if (pattern && !readRuleLastSegmentMayMatch(pattern, target)) return false
  // Relative gitignore rules can match at any depth; a single slash also
  // depends on settings-source provenance, absent from the merged policy.
  // Keep the complete inline fallback rather than prove access incorrectly.
  if (!pattern.startsWith('//') && !pattern.startsWith('~/')) return true
  if (pattern.startsWith('~/') && (!launch.env.HOME || !isAbsolute(launch.env.HOME))) return true
  const absolute = pattern.startsWith('//') ? pattern.slice(1)
    : pattern.startsWith('~/') ? join(launch.env.HOME ?? '', pattern.slice(2))
    : resolve(launch.cwd, pattern.replace(/^\//, ''))
  const candidates = new Set([resolve(target), realpathSync(target)])
  // Like the settings globber: case does not count, and a rule that names a folder covers what is in it.
  const re = new RegExp(`^${globToRegExpBody(absolute.replace(/\/+$/, ''))}(?:/.*)?$`, 'i')
  // An unanchored ** rule may match any component, including real symlink paths.
  if (pattern.startsWith('**')) {
    const suffix = new RegExp(`(?:^|/)${globToRegExpBody(pattern)}$`)
    if ([...candidates].some(p => suffix.test(toPosix(p)))) return true
  }
  return [...candidates].some(p => re.test(toPosix(p)))
}

/** N4: a Read pattern whose last segment is a plain literal (with single '*'
 * wildcards) can only match a path having a component of that name: the
 * settings globber matches the basename or a parent directory. When no
 * component of either the logical or the real path matches, the rule cannot
 * apply to the target. Complex segments, and any error, fall through to the
 * conservative rule. Matching is case-insensitive because the globber is.
 * The segment is examined only if it is a whitelist match: letters, digits,
 * '_', '.', '*', '-'; not dots only; no '**'. Anything else ('~', '.', '..',
 * extglob such as '@(a|b)', spaces, other characters) may match.
 */
function readRuleLastSegmentMayMatch(pattern: string, target: string): boolean {
  try {
    const trimmed = pattern.replace(/\/$/, '')
    const segment = trimmed.slice(trimmed.lastIndexOf('/') + 1)
    if (segment === '' || segment.includes('**') || /[?{}\[\]!\\]/.test(segment)) return true
    if (!/^[A-Za-z0-9_.*-]+$/.test(segment) || /^\.+$/.test(segment)) return true
    const body = segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '[^/]*')
    const re = new RegExp(`^${body}$`, 'i')
    for (const path of new Set([resolve(target), realpathSync(target)])) {
      if (toPosix(path).split('/').some(component => component !== '' && re.test(component))) return true
    }
    return false
  } catch {
    return true
  }
}

/** N2: the owner's attestation that a Read hook is exactly the listed command
 * running a script with the listed hash. It is an allowlist the owner writes
 * and maintains deliberately; this module never runs the hook.
 * Anything but the exact shape yields an empty allowlist, without throwing.
 */
function readAttestedHookAllowlist(launch: ApiHelperLaunchContext): { command: string; script: string; sha256: string }[] {
  try {
    const read = readStrictJsonObject(join(launch.projectRoot, 'store', 'api-helper-hook-allowlist.json'))
    if (read.status !== 'ok') return []
    const value = read.value
    if (Object.keys(value).some(k => !['version', 'hooks'].includes(k)) || value.version !== 1 || !Array.isArray(value.hooks)) return []
    const out: { command: string; script: string; sha256: string }[] = []
    for (const item of value.hooks as unknown[]) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return []
      const record = item as Record<string, unknown>
      if (Object.keys(record).some(k => !['command', 'script', 'sha256'].includes(k))) return []
      if (typeof record.command !== 'string' || typeof record.script !== 'string' || !isAbsolute(record.script)) return []
      if (typeof record.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(record.sha256)) return []
      out.push({ command: record.command, script: record.script, sha256: record.sha256 })
    }
    return out
  } catch {
    return []
  }
}

function attestedScriptHash(entry: { script: string; sha256: string }): string | null {
  try {
    const real = realpathSync(entry.script)
    // Open once, then check and read through the descriptor, so a FIFO, socket
    // or device standing in for the script is never opened for a blocking read.
    const fd = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      if (!fstatSync(fd).isFile()) return null
      return createHash('sha256').update(readFileSync(fd)).digest('hex')
    } finally { closeSync(fd) }
  } catch {
    return null
  }
}

/** Every hook command must have at least one allowlist row, and EVERY row
 * carrying that command must hold the listed hash; one stale duplicate row
 * fails the entry. Anything but the exact shape is not attested, without throwing.
 */
function hookEntryIsAttested(entry: Record<string, unknown>, allowlist: { command: string; script: string; sha256: string }[]): boolean {
  if (!Array.isArray(entry.hooks) || entry.hooks.length === 0) return false
  const commands: string[] = []
  for (const item of entry.hooks as unknown[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    const hook = item as Record<string, unknown>
    if (Object.keys(hook).some(k => !['type', 'command', 'timeout', 'onFailure'].includes(k))) return false
    if (hook.type !== 'command' || typeof hook.command !== 'string') return false
    if (hook.timeout !== undefined && typeof hook.timeout !== 'number') return false
    // Every fail-closed gate carries it (gateHookHandler): it only says what a broken run of the attested script does.
    if ('onFailure' in hook && hook.onFailure !== 'block') return false
    commands.push(hook.command)
  }
  return commands.every(command => {
    const rows = allowlist.filter(a => a.command === command)
    return rows.length > 0 && rows.every(row => attestedScriptHash(row) === row.sha256)
  })
}

/** N1: a matcher that is a real regex matching neither 'Read' nor 'read'
 * cannot select the Read tool, so the hook is unrelated to it. Literal
 * alternations matched case-sensitive substrings before; the regex test
 * covers them and more (anchors, character classes) and stays closed for
 * '', '*', non-strings and patterns that fail to compile. A matcher with
 * leading or trailing whitespace or a backslash may select Read as well.
 */
function hookMatcherUnrelatedToRead(matcher: unknown): boolean {
  if (typeof matcher !== 'string' || matcher === '' || matcher === '*' || matcher !== matcher.trim() || matcher.includes('\\')) return false
  try {
    return !new RegExp(matcher).test('Read') && !new RegExp(matcher, 'i').test('Read')
  } catch {
    return false
  }
}

/** N3: a plugin without any hooks cannot veto a Read. The key must be
 * 'plugin@marketplace' (letters, digits, '.', '_', '-' only). Every install
 * record must have an absolute installPath inside the plugin cache, ship no
 * hooks directory and declare no hooks in its manifest. The marketplace
 * manifest must exist and be well formed, with no hooks entry for the plugin,
 * and the marketplace must be installed at plugins/marketplaces/<marketplace>.
 * Any missing, malformed or unreadable evidence keeps the plugin disqualifying.
 */
function enabledPluginShipsNoHooks(key: string, launch: ApiHelperLaunchContext): boolean {
  try {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key)) return false
    const at = key.indexOf('@')
    const plugin = key.slice(0, at)
    const marketplace = key.slice(at + 1)
    const pluginsDir = join(launch.configDir, 'plugins')
    const cacheReal = realpathSync(join(pluginsDir, 'cache'))
    const registry = readStrictJsonObject(join(pluginsDir, 'installed_plugins.json'))
    if (registry.status !== 'ok' || registry.value.version !== 2) return false
    const all = registry.value.plugins
    if (!all || typeof all !== 'object' || Array.isArray(all)) return false
    const records = (all as Record<string, unknown>)[key]
    if (!Array.isArray(records) || records.length === 0) return false
    for (const record of records) {
      if (!record || typeof record !== 'object' || Array.isArray(record)) return false
      const installPath = (record as Record<string, unknown>).installPath
      if (typeof installPath !== 'string' || !installPath || !isAbsolute(installPath)) return false
      const real = realpathSync(installPath)
      if (!statSync(real).isDirectory() || !isStrictDescendant(cacheReal, real)) return false
      try {
        lstatSync(join(real, 'hooks'))
        return false
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false
      }
      const manifest = readStrictJsonObject(join(real, '.claude-plugin', 'plugin.json'))
      if (manifest.status === 'invalid' || (manifest.status === 'ok' && 'hooks' in manifest.value)) return false
    }
    const entry = readStrictJsonObject(join(pluginsDir, 'marketplaces', marketplace, '.claude-plugin', 'marketplace.json'))
    if (entry.status !== 'ok') return false
    const listed = entry.value.plugins
    if (!Array.isArray(listed)) return false
    for (const item of listed) {
      if (!item || typeof item !== 'object' || Array.isArray(item) || typeof (item as Record<string, unknown>).name !== 'string') return false
    }
    if (listed.some(item => (item as Record<string, unknown>).name === plugin && 'hooks' in item)) return false
    const known = readStrictJsonObject(join(pluginsDir, 'known_marketplaces.json'))
    if (known.status !== 'ok') return false
    const knownEntry = known.value[marketplace]
    if (!isPlainObject(knownEntry) || typeof knownEntry.installLocation !== 'string' || !isAbsolute(knownEntry.installLocation)) return false
    if (realpathSync(knownEntry.installLocation) !== realpathSync(join(pluginsDir, 'marketplaces', marketplace))) return false
    return true
  } catch {
    return false
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function extraMarketplacesAreRemote(value: unknown): boolean {
  if (!isPlainObject(value)) return false
  for (const entry of Object.values(value)) {
    if (!isPlainObject(entry) || !isPlainObject(entry.source)) return false
    if (entry.source.source !== 'github' && entry.source.source !== 'git') return false
  }
  return true
}

function settingsAllowRead(settings: Record<string, unknown>, target: string, launch: ApiHelperLaunchContext): boolean {
  if (settingsMayAlterLaunch(settings)) return false
  if (settings.sandbox !== undefined) {
    const sandbox = settings.sandbox
    if (!sandbox || typeof sandbox !== 'object' || Array.isArray(sandbox)) return false
    const filesystem = (sandbox as Record<string, unknown>).filesystem
    if (filesystem !== undefined) {
      if (!filesystem || typeof filesystem !== 'object' || Array.isArray(filesystem)) return false
      if ((filesystem as Record<string, unknown>).denyRead !== undefined || (filesystem as Record<string, unknown>).allowManagedReadPathsOnly !== undefined) return false
    }
  }
  const permissions = settings.permissions
  if (permissions !== undefined) {
    if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) return false
    const p = permissions as Record<string, unknown>
    if (Object.keys(p).some(k => !['allow', 'deny', 'ask', 'defaultMode', 'additionalDirectories'].includes(k))) return false
    for (const key of ['deny', 'ask']) {
      if (p[key] === undefined) continue
      if (!Array.isArray(p[key]) || (p[key] as unknown[]).some(r => typeof r !== 'string' || readRuleMayMatch(r, target, launch))) return false
    }
  }
  // Hooks and plugins can veto/replace a Read even in bypass mode. Do not execute
  // arbitrary hooks as a probe, nor guess their outcome from their command text.
  // Narrowings N1-N3 only lift entries proven unable to touch Read.
  if (settings.enabledPlugins !== undefined) {
    if (!settings.enabledPlugins || typeof settings.enabledPlugins !== 'object' || Array.isArray(settings.enabledPlugins)) return false
    const enabled = settings.enabledPlugins as Record<string, unknown>
    // Only exactly `false` (disabled) or exactly `true` plus proof of no hooks (N3) pass; any other value fails.
    if (Object.keys(enabled).some(key => {
      if (enabled[key] === false) return false
      if (enabled[key] !== true) return true
      return !enabledPluginShipsNoHooks(key, launch)
    })) return false
  }
  // An extra known marketplace may reinstall a plugin from elsewhere; only
  // github/git sources keep it where the checks above look. Any other shape fails.
  if (settings.extraKnownMarketplaces !== undefined && !extraMarketplacesAreRemote(settings.extraKnownMarketplaces)) return false

  let allowlist: { command: string; script: string; sha256: string }[] | null = null
  if (settings.hooks !== undefined) {
    if (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks)) return false
    for (const event of ['PreToolUse', 'PermissionRequest']) {
      const entries = (settings.hooks as Record<string, unknown>)[event]
      if (entries === undefined) continue
      if (!Array.isArray(entries)) return false
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') return false
        const matcher = (entry as Record<string, unknown>).matcher
        if (hookMatcherUnrelatedToRead(matcher)) continue
        // The matcher may select Read. Only the owner's attestation (N2) accepts it.
        if (allowlist === null) allowlist = readAttestedHookAllowlist(launch)
        if (!hookEntryIsAttested(entry as Record<string, unknown>, allowlist)) return false
      }
    }
  }
  return true
}

function settingsMayAlterLaunch(settings: Record<string, unknown>): boolean {
  for (const key of ['settingSources', 'settingsSources', 'settingsSource', 'policyHelper']) {
    if (settings[key] !== undefined) return true
  }
  if (settings.env !== undefined) {
    if (!settings.env || typeof settings.env !== 'object' || Array.isArray(settings.env)) return true
    if (Object.keys(settings.env).some(k => DISQUALIFYING_SETTINGS_ENV_KEYS.has(k) || k.startsWith('CLAUDE_MD_'))) return true
  }
  return false
}

function launchSettingsPaths(launch: ApiHelperLaunchContext): string[] | null {
  const paths = new Set<string>(launch.extraSettingsPaths)
  // Include ancestors conservatively, as well as both user-scope files. The
  // provisioner's copied settings are read AFTER provisioning, not predicted.
  for (const dir of new Set([...ancestorDirsInclusive(launch.cwd, launch.projectRoot), ...ancestorDirsInclusive(realpathSync(launch.cwd), realpathSync(launch.projectRoot))])) {
    if (!isUsableOptionalDir(join(dir, '.claude'))) return null
    paths.add(join(dir, '.claude', 'settings.json'))
    paths.add(join(dir, '.claude', 'settings.local.json'))
  }
  if (!isUsableOptionalDir(launch.configDir)) return null
  for (const file of ['settings.json', 'settings.local.json', 'managed-settings.json']) paths.add(join(launch.configDir, file))
  for (const managed of launch.managedSettingsPaths ?? defaultManagedSettingsPaths()) {
    paths.add(managed)
    const dropIns = collectManagedDropInSettings(managed)
    if (dropIns === null) return null
    for (const file of dropIns) paths.add(file)
  }
  return [...paths]
}

function launchAllowsRead(target: string, launch: ApiHelperLaunchContext): boolean {
  if (!launch.bypassPermissions || !isAbsolute(launch.cwd) || !isAbsolute(launch.configDir)) return false
  if (!launch.cliVersion || launch.cliVersion !== launch.policyEngineVersion) return false
  if (realpathSync(launch.cwd) !== realpathSync(launch.projectRoot) && !isStrictDescendant(realpathSync(launch.projectRoot), realpathSync(launch.cwd))) return false
  // Captured config-dir and code-mode values have their own checks below;
  // settings-provided values remain conservatively disqualifying by presence.
  if (Object.keys(launch.env).some(k => (DISQUALIFYING_SETTINGS_ENV_KEYS.has(k) && k !== 'CLAUDE_CONFIG_DIR' && k !== 'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE') || k.startsWith('CLAUDE_MD_'))) return false
  if (launch.env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE === '1') return false
  if (launch.env.CLAUDE_CONFIG_DIR && resolve(launch.env.CLAUDE_CONFIG_DIR) !== resolve(launch.configDir)) return false
  if (launch.disallowedTools.some(r => readRuleMayMatch(r, target, launch))) return false
  if (!launch.policySettings || !launch.policySettings.every(s => settingsAllowRead(s, target, launch))) return false
  const paths = launchSettingsPaths(launch)
  if (paths === null) return false
  for (const file of paths) {
    const read = readStrictJsonObject(file)
    if (read.status === 'invalid' || (read.status === 'ok' && !settingsAllowRead(read.value, target, launch))) return false
  }
  return true
}

const API_HELPER_BLOCK_BODY_RE = /<!-- BEGIN GENERATED: api-helper(?:\s[^\n]*?)?-->([\s\S]*?)<!-- END GENERATED: api-helper -->/

function hasConfigValue(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim() !== ''
  return true
}

function hasNonEmptyArgs(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'string') return value.trim() !== ''
  return true
}

function isStrictDescendant(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child))
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel)
}

function ancestorDirsInclusive(descendant: string, ancestor: string): string[] {
  const target = resolve(ancestor)
  const out: string[] = []
  let cur = resolve(descendant)
  while (true) {
    out.push(cur)
    if (cur === target) break
    const next = dirname(cur)
    if (next === cur) break
    cur = next
  }
  return out
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/')
}

function globToRegExpBody(pattern: string): string {
  let out = ''
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 2
        } else {
          out += '.*'
          i += 1
        }
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return out
}

interface ExcludeMatchContext {
  rootFilePaths: Set<string>
  rootDirPaths: Set<string>
  bases: string[]
}

function excludePatternMayMatchRoot(rawPattern: string, settingsPath: string, ctx: ExcludeMatchContext): boolean {
  const pattern = rawPattern.trim()
  if (pattern === '') return false
  const norm = toPosix(pattern)
  // Fail closed on complex glob constructs (brace expansion, char classes, negation).
  if (/[{}\[\]!]/.test(norm)) return true

  const settingsDir = dirname(settingsPath)
  const settingsParent = dirname(settingsDir)
  const bases = [...ctx.bases, settingsDir, settingsParent]

  if (!/[*?]/.test(norm)) {
    if (isAbsolute(pattern)) {
      const resolved = resolve(pattern)
      if (ctx.rootFilePaths.has(resolved) || ctx.rootDirPaths.has(resolved)) return true
      try {
        const real = realpathSync(resolved)
        if (ctx.rootFilePaths.has(real) || ctx.rootDirPaths.has(real)) return true
      } catch { /* non-existent target cannot alias an existing root CLAUDE.md */ }
      return false
    }
    const stripped = norm.replace(/^\.\//, '')
    if (stripped === 'CLAUDE.md') return true
    for (const base of bases) {
      const candidate = resolve(base, pattern)
      if (ctx.rootFilePaths.has(candidate) || ctx.rootDirPaths.has(candidate)) return true
      try {
        const real = realpathSync(candidate)
        if (ctx.rootFilePaths.has(real) || ctx.rootDirPaths.has(real)) return true
      } catch { /* ignore */ }
    }
    // Unanchored relative suffix (e.g. "project/CLAUDE.md")
    for (const rootPath of ctx.rootFilePaths) {
      const posixRoot = toPosix(rootPath)
      if (posixRoot === stripped || posixRoot.endsWith(`/${stripped}`)) return true
    }
    return false
  }

  const body = globToRegExpBody(norm)
  const anchored = new RegExp(`^${body}$`)
  const unanchored = norm.startsWith('/') ? null : new RegExp(`(?:^|/)${body}$`)
  const candidates = new Set<string>(['CLAUDE.md'])
  for (const rootPath of ctx.rootFilePaths) {
    const posixRoot = toPosix(rootPath)
    candidates.add(posixRoot)
    for (const base of bases) {
      const rel = toPosix(relative(base, rootPath))
      candidates.add(rel)
      if (!rel.startsWith('.') && !rel.startsWith('/')) candidates.add(`./${rel}`)
    }
  }
  for (const candidate of candidates) {
    if (anchored.test(candidate)) return true
    if (unanchored && unanchored.test(candidate)) return true
  }
  return false
}

const DISQUALIFYING_SETTINGS_ENV_KEYS = new Set([
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE',
  'CLAUDE_CODE_DISABLE_CLAUDE_MD',
  'CLAUDE_CODE_SIMPLE',
  'CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD',
])

function settingsMayPreventRootInheritance(settingsPath: string, ctx: ExcludeMatchContext): boolean {
  const read = readStrictJsonObject(settingsPath)
  if (read.status === 'missing') return false
  if (read.status === 'invalid') return true
  const obj = read.value

  if (obj.settingSources !== undefined && obj.settingSources !== null) return true
  if (obj.settingsSources !== undefined && obj.settingsSources !== null) return true
  if (obj.settingsSource !== undefined && obj.settingsSource !== null) return true

  if (obj.env !== undefined && obj.env !== null) {
    if (typeof obj.env !== 'object' || Array.isArray(obj.env)) return true
    for (const key of Object.keys(obj.env as Record<string, unknown>)) {
      if (DISQUALIFYING_SETTINGS_ENV_KEYS.has(key) || key.startsWith('CLAUDE_MD_')) return true
    }
  }

  if (obj.claudeMdExcludes !== undefined && obj.claudeMdExcludes !== null) {
    if (!Array.isArray(obj.claudeMdExcludes)) return true
    for (const entry of obj.claudeMdExcludes) {
      if (typeof entry !== 'string') return true
      if (excludePatternMayMatchRoot(entry, settingsPath, ctx)) return true
    }
  }
  return false
}

function defaultManagedSettingsPaths(): string[] {
  if (process.platform === 'linux') return ['/etc/claude-code/managed-settings.json']
  if (process.platform === 'darwin') return ['/Library/Application Support/ClaudeCode/managed-settings.json']
  return []
}

function collectManagedDropInSettings(managedFile: string): string[] | null {
  const dropInDir = join(dirname(managedFile), 'managed-settings.d')
  try {
    const lst = lstatSync(dropInDir)
    if (!lst.isDirectory() && !lst.isSymbolicLink()) return null
    const st = statSync(dropInDir)
    if (!st.isDirectory()) return null
    return readdirSync(dropInDir).filter(entry => entry.endsWith('.json')).sort().map(entry => join(dropInDir, entry))
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null
  }
}

function isUsableOptionalDir(dirPath: string, mustStayInside?: string): boolean {
  try {
    const lst = lstatSync(dirPath)
    if (lst.isSymbolicLink()) {
      const real = realpathSync(dirPath)
      if (mustStayInside && !isStrictDescendant(mustStayInside, real)) return false
    }
    return statSync(dirPath).isDirectory()
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

export interface RootApiHelperInheritanceOptions {
  projectRoot: string
  agentDir: string
  configPath: string | null
  rootClaudeMdPath: string
  expectedRootBlockBody: string
  excludedByConfig: boolean
  managedSettingsPaths?: readonly string[]
  launch?: ApiHelperLaunchContext
}

/** Prove that a sub-agent demonstrably inherits the root CLAUDE.md api-helper block.
 * Fail closed on any uncertainty: exclusions, alternate working dirs, remote hosts,
 * unknown settings sources, unreadable files, or a root CLAUDE.md lacking the current block.
 */
export function agentInheritsRootApiHelper(opts: RootApiHelperInheritanceOptions): boolean {
  try {
    if (!opts.launch || realpathSync(opts.launch.cwd) !== realpathSync(opts.agentDir) || !launchAllowsRead(opts.rootClaudeMdPath, opts.launch)) return false
    if (opts.excludedByConfig) return false

    const configRead = opts.configPath === null
      ? { status: 'missing' as const }
      : readStrictJsonObject(opts.configPath)
    if (configRead.status === 'invalid') return false
    const config = configRead.status === 'ok' ? configRead.value : {}

    if (hasConfigValue(config.remoteHost) || hasConfigValue(config.remoteWorkdir)) return false
    if (hasConfigValue(config.engine) && (typeof config.engine !== 'string' || config.engine.trim() !== 'claude')) return false

    const parsedUser = parseRunAsUser(config)
    if (!parsedUser.ok) return false

    const logicalProjectRoot = resolve(opts.projectRoot)
    const logicalAgentDir = resolve(opts.agentDir)
    const logicalRootClaudeMd = resolve(opts.rootClaudeMdPath)
    if (basename(logicalRootClaudeMd) !== 'CLAUDE.md' || resolve(dirname(logicalRootClaudeMd)) !== logicalProjectRoot) return false
    if (!isStrictDescendant(logicalProjectRoot, logicalAgentDir)) return false

    let realProjectRoot: string
    let realAgentDir: string
    let realRootClaudeMd: string
    try {
      realProjectRoot = realpathSync(logicalProjectRoot)
      realAgentDir = realpathSync(logicalAgentDir)
      if (!statSync(realAgentDir).isDirectory()) return false
      realRootClaudeMd = realpathSync(logicalRootClaudeMd)
    } catch {
      return false
    }
    if (!isStrictDescendant(realProjectRoot, realAgentDir)) return false

    // Alternate working directories break ancestor CLAUDE.md inheritance or use uninspected cwd settings.
    for (const key of ['workingDir', 'workDir', 'workdir', 'cwd'] as const) {
      if (!hasConfigValue(config[key])) continue
      const rawDir = config[key]
      if (typeof rawDir !== 'string' || !isAbsolute(rawDir.trim())) return false
      try {
        if (realpathSync(rawDir.trim()) !== realAgentDir) return false
      } catch {
        return false
      }
    }

    // Unknown or custom settings sources in agent-config.json cannot be proven not to exclude root CLAUDE.md.
    const defaultIsolatedConfigDir = join(logicalAgentDir, '.claude-config')
    if (hasConfigValue(config.claudeConfigDir)) {
      if (typeof config.claudeConfigDir !== 'string' || !isAbsolute(config.claudeConfigDir.trim())) return false
      const configured = resolve(config.claudeConfigDir.trim())
      if (configured !== defaultIsolatedConfigDir) {
        try {
          if (realpathSync(configured) !== realpathSync(defaultIsolatedConfigDir)) return false
        } catch {
          return false
        }
      }
    }
    for (const key of ['claudePlan', 'plan', 'configDir', 'settings', 'settingsPath', 'settingsFile', 'extraSettings'] as const) {
      if (hasConfigValue(config[key])) return false
    }
    for (const key of ['settingSources', 'settingsSources', 'settingsSource', 'claudeMdExcludes'] as const) {
      if (config[key] !== undefined && config[key] !== null) return false
    }
    for (const key of ['claudeArgs', 'extraArgs', 'cliArgs'] as const) {
      if (hasNonEmptyArgs(config[key])) return false
    }
    if (config.isolatedConfig !== undefined && config.isolatedConfig !== null && config.isolatedConfig !== true) return false

    // Verify the isolated config dir itself is not an unreadable path or external symlink.
    if (!isUsableOptionalDir(defaultIsolatedConfigDir, realAgentDir)) return false

    // Prove the agent can actually read root CLAUDE.md and that it carries the current root api-helper block.
    if (!canReadApiHelperReference(logicalRootClaudeMd, parsedUser.user)) return false
    let rootText: string
    try {
      rootText = readFileSync(logicalRootClaudeMd, 'utf8')
    } catch {
      return false
    }
    const blockMatch = API_HELPER_BLOCK_BODY_RE.exec(rootText)
    if (!blockMatch || blockMatch[1] !== `\n${opts.expectedRootBlockBody}\n`) return false
    if ([...rootText.matchAll(new RegExp(API_HELPER_BLOCK_BODY_RE.source, 'g'))].length !== 1) return false

    const ctx: ExcludeMatchContext = {
      rootFilePaths: new Set([logicalRootClaudeMd, realRootClaudeMd, join(realProjectRoot, 'CLAUDE.md')]),
      rootDirPaths: new Set([logicalProjectRoot, realProjectRoot]),
      bases: [logicalAgentDir, realAgentDir, logicalProjectRoot, realProjectRoot],
    }

    for (const settings of opts.launch.policySettings ?? []) {
      const excludes = settings.claudeMdExcludes
      if (excludes === undefined) continue
      if (!Array.isArray(excludes) || excludes.some(p => typeof p !== 'string' || excludePatternMayMatchRoot(p, join(opts.launch!.configDir, 'settings.json'), ctx))) return false
    }

    const settingsPaths = new Set<string>()
    const effectivePaths = launchSettingsPaths(opts.launch)
    if (effectivePaths === null) return false
    for (const path of effectivePaths) settingsPaths.add(path)
    for (const dir of [...ancestorDirsInclusive(logicalAgentDir, logicalProjectRoot), ...ancestorDirsInclusive(realAgentDir, realProjectRoot)]) {
      const dotClaude = join(dir, '.claude')
      if (!isUsableOptionalDir(dotClaude)) return false
      settingsPaths.add(join(dotClaude, 'settings.json'))
      settingsPaths.add(join(dotClaude, 'settings.local.json'))
    }
    for (const agentBase of [logicalAgentDir, realAgentDir]) {
      settingsPaths.add(join(agentBase, '.claude-config', 'settings.json'))
      settingsPaths.add(join(agentBase, '.claude-config', 'settings.local.json'))
    }
    const managedPaths = opts.managedSettingsPaths ?? defaultManagedSettingsPaths()
    for (const managedFile of managedPaths) {
      settingsPaths.add(managedFile)
      const dropIns = collectManagedDropInSettings(managedFile)
      if (dropIns === null) return false
      for (const dropIn of dropIns) settingsPaths.add(dropIn)
    }

    for (const settingsPath of settingsPaths) {
      if (settingsMayPreventRootInheritance(settingsPath, ctx)) return false
    }
    return true
  } catch {
    return false
  }
}
