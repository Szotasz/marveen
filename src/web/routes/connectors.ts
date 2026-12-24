import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, basename } from 'node:path'
import { homedir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { PROJECT_ROOT, OLLAMA_URL } from '../../config.js'
import { logger } from '../../logger.js'
import {
  slugify as slugifyMcp,
  catalogMatchesConfigured,
  type McpListEntry,
} from '../../mcp-list-parser.js'
import { atomicWriteFileSync, writeMcpJsonFile } from '../atomic-write.js'
import { readFileOr, AGENTS_BASE_DIR, listAgentNames , readJsonObjectForWrite } from '../agent-config.js'
import { getMcpListCache, refreshMcpListCache, purgeFromMcpListCache } from '../mcp-list.js'
import { readBody, json } from '../http-helpers.js'
import { mayActAsOwner, refuseOwner } from './auth.js'
import { mayActInternally, setAsideDeleted } from '../internal-approvals.js'
import { getExternalProjectPaths, addExternalProjectPath, removeExternalProjectPath, getGitHubRepos, installGitHubRepo, removeGitHubRepo, updateGitHubRepo, detectRequiredEnvVars, parseRunScriptsFlag } from '../dashboard-settings.js'
import { listSecrets, setSecret, getSecret, deleteSecret, updateSecretLabel, normalizeVaultLabel, VAULT_LABEL_MAX_LENGTH } from '../vault.js'
import { claimedAgentOf, logVaultRead, isDesktopSecretId, isSshPrivateKeyId, isWebLoginSecretId, principalOf, readVaultAcl, vaultReadRefused, vaultAclMode } from '../vault-acl.js'
import {
  getBindings, addBinding, removeBinding, removeBindingsForSecret,
  syncSecret, syncAllBindings, scanMcpConfigs, unsyncBinding,
} from '../vault-bindings.js'
import type { RouteContext } from './types.js'

const execFileAsync = promisify(execFile)

// `claude mcp add` / `claude mcp remove` as an argv (no shell) and off the event
// loop: the synchronous shell form froze the whole dashboard for as long as the
// CLI took (timeouts of 15-30 s). stdin is closed at once, as the sync call did.
async function execClaudeMcp(args: string[], timeout: number): Promise<void> {
  // The shell form threw on a non-string value (its quoting helper calls .replace on
  // it); execFile would stringify it and run the CLI. Keep the refusal.
  if (args.some((a) => typeof a !== 'string')) throw new TypeError('claude mcp: every argument must be a string')
  const pending = execFileAsync('claude', args, { timeout, encoding: 'utf-8' })
  pending.child.stdin?.end()
  await pending
}

// The CLI operations still run one at a time, as the synchronous form did: each
// one rewrites the same CLI config file, and two overlapping requests (a double
// click on "install", an uninstall racing an add of the same name) must not
// interleave. A multi-call operation (the uninstall's user-then-project
// fallback) holds the slot for all of its calls.
let claudeMcpQueue: Promise<unknown> = Promise.resolve()

function serializeClaudeMcp<T>(op: () => Promise<T>): Promise<T> {
  const run = claudeMcpQueue.then(op)
  claudeMcpQueue = run.catch(() => {})
  return run
}

function runClaudeMcp(args: string[], timeout: number): Promise<void> {
  return serializeClaudeMcp(() => execClaudeMcp(args, timeout))
}

// The catalog is the union of the committed mcp-catalog.json (the MCPs the
// central devs ship) and an optional, gitignored mcp-catalog.local.json where
// a user keeps their own dev-only MCPs. This way a user's private MCP list
// never lands in git and other users don't inherit it. Entries from the local
// file override committed ones with the same id. A broken local file is
// non-fatal (logged + ignored) so it can't take down the whole catalog.
function localCatalogPath(): string {
  return join(PROJECT_ROOT, 'mcp-catalog.local.json')
}

function readLocalCatalog(): any[] {
  const localPath = localCatalogPath()
  if (!existsSync(localPath)) return []
  try {
    const parsed = JSON.parse(readFileSync(localPath, 'utf-8'))
    if (Array.isArray(parsed)) return parsed
    logger.warn({ localPath }, 'mcp-catalog.local.json is not a JSON array, ignoring')
  } catch (err) {
    logger.error({ err }, 'Failed to parse mcp-catalog.local.json, ignoring')
  }
  return []
}

function loadMcpCatalog(): any[] {
  const central = JSON.parse(readFileSync(join(PROJECT_ROOT, 'mcp-catalog.json'), 'utf-8')) as any[]
  const byId = new Map<string, any>()
  for (const item of central) byId.set(String(item.id), item)
  for (const item of readLocalCatalog()) byId.set(String(item.id), item)
  return [...byId.values()]
}

// Slugs of every MCP server declared in a .mcp.json / .claude.json the fleet
// can see. The mcp-list cache (`claude mcp list`) only reflects servers Claude
// Code has actually spawned this run, and a catalog id ("gmail") rarely equals
// the server name a user chose ("gmail-egov", "gmail-personal"). Collecting the
// configured names lets the catalog mark an entry installed by exact id or the
// "<id>-<variant>" naming convention, so a working, configured connector stops
// showing as "telepítésre vár".
function collectConfiguredServerSlugs(): Set<string> {
  const slugs = new Set<string>()
  const files = [
    join(PROJECT_ROOT, '.mcp.json'),
    join(homedir(), '.claude.json'),
  ]
  for (const agentName of listAgentNames()) {
    files.push(join(AGENTS_BASE_DIR, agentName, '.mcp.json'))
  }
  for (const extPath of getExternalProjectPaths()) {
    files.push(join(extPath, '.mcp.json'))
  }
  for (const f of files) {
    try {
      const parsed = JSON.parse(readFileOr(f, '{}'))
      for (const name of Object.keys(parsed.mcpServers || {})) {
        const s = slugifyMcp(name)
        if (s) slugs.add(s)
      }
    } catch { /* ignore unreadable / malformed config */ }
  }
  return slugs
}

// Persist a user-installed MCP into the gitignored local catalog so it shows up
// in the dashboard catalog as a user-local entry (and can be re-installed). Env
// values are stored blank -- only the variable names are kept, mirroring the
// committed catalog -- so secrets never land in this file. Upserts by id.
function upsertLocalCatalogEntry(entry: any): void {
  const local = readLocalCatalog()
  const idx = local.findIndex(e => String(e.id) === String(entry.id))
  if (idx >= 0) local[idx] = { ...local[idx], ...entry }
  else local.push(entry)
  atomicWriteFileSync(localCatalogPath(), JSON.stringify(local, null, 2) + '\n')
}

// Move install-time env secrets out of plaintext: store each in the Vault and
// bind it so the target config (~/.claude.json or .mcp.json) holds only a
// `vault:` ref plus the resolver wrapper -- never the raw value. This is what
// the install modal already promises ("titkosítva a Vault-ba kerülnek").
//
// Fail-closed: on any vault/bind/sync error we throw. The server was already
// registered by `claude mcp add` WITHOUT the secret, so it stands non-functional
// but leaks nothing; the caller surfaces the error and the user re-adds the
// secret from the Vault page.
export function vaultAndBindEnvSecrets(
  serverName: string,
  mcpFilePath: string,
  envSecrets: Record<string, string>,
): void {
  const vaultIdOf = (key: string): string => `${slugifyMcp(serverName)}-${key.toLowerCase()}`
  // SSHKULCSIRO923: the names decide the id, so it can fall among the entries the SSH key pool, the web logins or the desktops own.
  // Asked for every key before the first one is stored.
  for (const [key, value] of Object.entries(envSecrets)) {
    if (value && (isSshPrivateKeyId(vaultIdOf(key)) || isWebLoginSecretId(vaultIdOf(key)) || isDesktopSecretId(vaultIdOf(key)))) {
      throw new Error(
        `A(z) "${key}" titkot nem taroltuk: a "${vaultIdOf(key)}" azonosito foglalt nev a Vaultban. ` +
        `A szerver telepitve van, de kulcs NELKUL. Telepitsd ujra mas szervernevvel.`,
      )
    }
  }
  for (const [key, value] of Object.entries(envSecrets)) {
    if (!value) continue
    const vaultId = vaultIdOf(key)
    setSecret(vaultId, `${key} (${serverName})`, value)
    addBinding({ vaultSecretId: vaultId, envVar: key, targets: [{ mcpFilePath, serverName }] })
    const result = syncSecret(vaultId)
    if (result.errors.length) {
      throw new Error(
        `A(z) "${key}" titkot nem sikerult a configba kotni: ${result.errors.join('; ')}. ` +
        `A szerver telepitve van, de a kulcs NELKUL (nem mukodik, de nem is szivarog plaintextben). ` +
        `Add meg ujra a kulcsot a Vault oldalon.`,
      )
    }
  }
}

/** AGENTCREATEPR2B-1119: the config of an MCP server already on this install, by name, looked up in the order the
 *  assign route always used (the project's server list, ~/.claude.json, every agent's and its projects' server list,
 *  the external project paths); null when none has it. The agent-create consumer reads it the same way. */
export function findConnectorConfig(connectorName: string): any | null {
  return findConnectorConfigWithSource(connectorName)?.config ?? null
}

/** findConnectorConfig with the file it came from (relative to the install, or ~/.claude.json, or the external path)
 *  and whether an agent can write that file: an agent's projects/<p> server list and an external project's are not
 *  behind the install-file gate (Dani #2940 n1), the install's, ~/.claude.json and agents/<n>/.mcp.json are. */
export function findConnectorConfigWithSource(connectorName: string): { config: any; source: string; agentWritable: boolean } | null {
  const configSources: Array<{ path: string; label: string; agentWritable: boolean }> = [
    { path: join(PROJECT_ROOT, '.mcp.json'), label: '.mcp.json', agentWritable: false },
    { path: join(homedir(), '.claude.json'), label: '~/.claude.json', agentWritable: false },
  ]
  for (const agentName of listAgentNames()) {
    configSources.push({ path: join(AGENTS_BASE_DIR, agentName, '.mcp.json'), label: `agents/${agentName}/.mcp.json`, agentWritable: false })
    const projectsDir = join(AGENTS_BASE_DIR, agentName, 'projects')
    if (existsSync(projectsDir)) {
      try {
        for (const proj of readdirSync(projectsDir)) {
          if (statSync(join(projectsDir, proj)).isDirectory()) {
            configSources.push({ path: join(projectsDir, proj, '.mcp.json'), label: `agents/${agentName}/projects/${proj}/.mcp.json`, agentWritable: true })
          }
        }
      } catch { /* ignore */ }
    }
  }
  for (const extPath of getExternalProjectPaths()) {
    configSources.push({ path: join(extPath, '.mcp.json'), label: join(extPath, '.mcp.json'), agentWritable: true })
  }
  for (const src of configSources) {
    try {
      const parsed = JSON.parse(readFileOr(src.path, '{}'))
      if (parsed.mcpServers && parsed.mcpServers[connectorName]) return { config: parsed.mcpServers[connectorName], source: src.label, agentWritable: src.agentWritable }
    } catch { /* fall through */ }
  }
  return null
}

/** AGENTCREATEPR2B-1119: one server config into an agent's server list, its other servers kept (the assign route's
 *  per-target write). The caller has checked the agent name against the known agents. */
export function writeConnectorIntoAgent(agentName: string, connectorName: string, connectorConfig: unknown): void {
  const mcpPath = join(AGENTS_BASE_DIR, agentName, '.mcp.json')
  const mcpConfig = readJsonObjectForWrite(mcpPath) as any
  if (!mcpConfig.mcpServers) mcpConfig.mcpServers = {}
  mcpConfig.mcpServers[connectorName] = connectorConfig
  writeMcpJsonFile(mcpPath, JSON.stringify(mcpConfig, null, 2))
}

export async function tryHandleConnectors(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method } = ctx

  // GET /api/connectors -- list every MCP server visible to Claude Code,
  // pulled from the local config files plus the cached `claude mcp list`
  // output. The CLI is not invoked here -- spawning every stdio / plugin
  // MCP for a health check would race the live Telegram bot.
  if (path === '/api/connectors' && method === 'GET') {
    type ConnectorEntry = {
      name: string
      status: string
      endpoint: string
      type: string
      source: 'plugin' | 'local-user' | 'local-project' | 'local' | 'claude.ai' | 'agent' | 'agent-project' | 'external-project'
      scope: string
    }
    const connectors: ConnectorEntry[] = []
    const globalSeen = new Set<string>()

    try {
      const settings = JSON.parse(readFileOr(join(homedir(), '.claude', 'settings.json'), '{}'))
      for (const pluginKey of Object.keys(settings.enabledPlugins || {})) {
        if (!settings.enabledPlugins[pluginKey]) continue
        const name = `plugin:${pluginKey.split('@')[0].toLowerCase()}`
        if (globalSeen.has(name)) continue
        globalSeen.add(name)
        connectors.push({ name, status: 'configured', endpoint: pluginKey, type: 'plugin', source: 'plugin', scope: 'plugin' })
      }
    } catch { /* ignore */ }

    const fileSources: Array<[string, 'local-project' | 'local-user', string]> = [
      [join(PROJECT_ROOT, '.mcp.json'), 'local-project', 'global'],
      [join(homedir(), '.claude.json'), 'local-user', 'global'],
    ]
    for (const [src, source, scope] of fileSources) {
      try {
        const parsed = JSON.parse(readFileOr(src, '{}'))
        const servers = parsed.mcpServers || {}
        for (const [name, cfg] of Object.entries(servers) as Array<[string, any]>) {
          if (globalSeen.has(name)) continue
          globalSeen.add(name)
          const endpoint = cfg?.url || cfg?.command || ''
          const type = cfg?.url ? 'remote' : 'local'
          connectors.push({ name, status: 'configured', endpoint: String(endpoint), type, source, scope })
        }
      } catch { /* ignore */ }
    }

    for (const entry of getMcpListCache().entries) {
      const key = entry.source === 'plugin' ? `plugin:${entry.normalizedId}` : entry.name
      if (globalSeen.has(key)) continue
      globalSeen.add(key)
      connectors.push({
        name: entry.name,
        status: entry.status === 'unknown' ? 'configured' : entry.status,
        endpoint: entry.endpoint,
        type: entry.source === 'claude.ai' ? 'remote' : 'local',
        source: entry.source === 'plugin' ? 'plugin'
               : entry.source === 'claude.ai' ? 'claude.ai'
               : 'local',
        scope: 'global',
      })
    }

    for (const agentName of listAgentNames()) {
      const agentMcpPath = join(AGENTS_BASE_DIR, agentName, '.mcp.json')
      try {
        const parsed = JSON.parse(readFileOr(agentMcpPath, '{}'))
        const servers = parsed.mcpServers || {}
        for (const [name, cfg] of Object.entries(servers) as Array<[string, any]>) {
          const endpoint = cfg?.url || cfg?.command || ''
          const type = cfg?.url ? 'remote' : 'local'
          connectors.push({ name, status: 'configured', endpoint: String(endpoint), type, source: 'agent', scope: `agent:${agentName}` })
        }
      } catch { /* ignore */ }

      const projectsDir = join(AGENTS_BASE_DIR, agentName, 'projects')
      if (existsSync(projectsDir)) {
        try {
          for (const proj of readdirSync(projectsDir)) {
            if (!statSync(join(projectsDir, proj)).isDirectory()) continue
            const projMcpPath = join(projectsDir, proj, '.mcp.json')
            try {
              const parsed = JSON.parse(readFileOr(projMcpPath, '{}'))
              const servers = parsed.mcpServers || {}
              for (const [name, cfg] of Object.entries(servers) as Array<[string, any]>) {
                const endpoint = cfg?.url || cfg?.command || ''
                const type = cfg?.url ? 'remote' : 'local'
                connectors.push({ name, status: 'configured', endpoint: String(endpoint), type, source: 'agent-project', scope: `project:${agentName}/${proj}` })
              }
            } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
      }
    }

    for (const extPath of getExternalProjectPaths()) {
      try {
        const parsed = JSON.parse(readFileOr(join(extPath, '.mcp.json'), '{}'))
        const servers = parsed.mcpServers || {}
        const projName = basename(extPath)
        for (const [name, cfg] of Object.entries(servers) as Array<[string, any]>) {
          const endpoint = cfg?.url || cfg?.command || ''
          const type = cfg?.url ? 'remote' : 'local'
          connectors.push({ name, status: 'configured', endpoint: String(endpoint), type, source: 'external-project', scope: `project:external/${projName}` })
        }
      } catch { /* ignore */ }
    }

    json(res, connectors)
    return true
  }

  if (path === '/api/connectors/status' && method === 'GET') {
    const cache = getMcpListCache()
    json(res, {
      cacheLastRefreshed: cache.lastRefreshed,
      cacheError: cache.error,
      refreshing: cache.refreshing,
    })
    return true
  }

  if (path === '/api/connectors/refresh' && method === 'POST') {
    const cache = await refreshMcpListCache()
    const httpStatus = cache.error ? 502 : 200
    json(res, {
      ok: !cache.error,
      count: cache.entries.length,
      lastRefreshed: cache.lastRefreshed,
      error: cache.error,
    }, httpStatus)
    return true
  }

  if (path === '/api/connectors/external-paths' && method === 'GET') {
    json(res, { paths: getExternalProjectPaths() })
    return true
  }

  if (path === '/api/connectors/external-paths' && method === 'POST') {
    // OWNERGATE2-1104: adds a project directory whose .mcp.json servers the dashboard then lists and offers to assign to agents; owner-only.
    if (!mayActInternally(ctx.auth, req, 'external_path_add', 'external project path added')) {
      refuseOwner(res, 'Adding an external project path needs the dashboard login (an owner session).')
      return true
    }
    const body = await readBody(req)
    const { path: p } = JSON.parse(body.toString()) as { path: string }
    const result = addExternalProjectPath(p)
    if (result.error) { json(res, { error: result.error, code: result.code }, 400); return true }
    json(res, { ok: true, paths: result.paths })
    return true
  }

  if (path === '/api/connectors/external-paths' && method === 'DELETE') {
    // OWNERGATE2-1104: removes an external project path (symmetric with the POST); owner-only.
    if (!mayActInternally(ctx.auth, req, 'external_path_remove', 'external project path removed')) {
      refuseOwner(res, 'Removing an external project path needs the dashboard login (an owner session).')
      return true
    }
    const body = await readBody(req)
    const { path: p } = JSON.parse(body.toString()) as { path: string }
    const paths = removeExternalProjectPath(p)
    json(res, { ok: true, paths })
    return true
  }

  if (path === '/api/connectors/github-repos' && method === 'GET') {
    json(res, { repos: getGitHubRepos() })
    return true
  }

  if (path === '/api/connectors/github-repos' && method === 'POST') {
    // OWNERGATE2-1104: clones a GitHub repo onto the host and runs npm install in it (with runScripts, its lifecycle scripts: code execution), and vaults the env values sent with it; owner-only.
    if (!mayActAsOwner(ctx.auth, req)) {
      refuseOwner(res, 'Installing a GitHub repo needs the dashboard login (an owner session).')
      return true
    }
    const body = await readBody(req)
    const { url, env, runScripts } = JSON.parse(body.toString()) as { url: string, env?: Record<string, string>, runScripts?: unknown }
    if (!url?.trim()) { json(res, { error: 'URL is required' }, 400); return true }
    const runScriptsFlag = parseRunScriptsFlag(runScripts)
    if (runScriptsFlag.error) { json(res, { error: runScriptsFlag.error }, 400); return true }

    const envVarMapping: Record<string, string> = {}
    if (env) {
      for (const [key, value] of Object.entries(env)) {
        const vaultId = `github-env-${key.toLowerCase()}-${Date.now()}`
        setSecret(vaultId, `${key} (GitHub repo)`, value)
        envVarMapping[key] = vaultId
      }
    }

    const result = await installGitHubRepo(
      url.trim(),
      Object.keys(envVarMapping).length > 0 ? envVarMapping : undefined,
      undefined,
      { runScripts: runScriptsFlag.value === true },
    )
    if (result.error) { json(res, { error: result.error }, 400); return true }
    json(res, { ok: true, repo: result.repo, requiredEnvVars: result.requiredEnvVars, installWarning: result.installWarning, scriptsSkipped: result.scriptsSkipped })
    return true
  }

  const githubRepoMatch = path.match(/^\/api\/connectors\/github-repos\/([^/]+)$/)
  if (githubRepoMatch && method === 'DELETE') {
    // OWNERGATE2-1104: deletes an installed GitHub repo's directory and entry; owner-only.
    const byOwner = mayActAsOwner(ctx.auth, req)
    if (!byOwner && !mayActInternally(ctx.auth, req, 'github_repo_remove', `GitHub repo ${githubRepoMatch[1]} removed`)) {
      refuseOwner(res, 'Removing a GitHub repo needs the dashboard login (an owner session).')
      return true
    }
    const name = decodeURIComponent(githubRepoMatch[1])
    // the button-free path keeps the clone: removeGitHubRepo then only drops the entry
    const clone = byOwner ? undefined : getGitHubRepos().find(r => r.name === name)?.path
    if (clone && existsSync(clone)) setAsideDeleted(clone, `repo-${name}`)
    const result = removeGitHubRepo(name)
    if (result.error) { json(res, { error: result.error }, 404); return true }
    json(res, { ok: true })
    return true
  }

  if (githubRepoMatch && method === 'PATCH') {
    // OWNERGATE2-1104: git pull plus npm install in the repo, and flips runScripts (lifecycle scripts: code execution); owner-only, like the POST.
    if (!mayActAsOwner(ctx.auth, req)) {
      refuseOwner(res, 'Updating a GitHub repo needs the dashboard login (an owner session).')
      return true
    }
    const name = decodeURIComponent(githubRepoMatch[1])
    // The body is optional (older clients send none); only `runScripts` is read.
    const raw = (await readBody(req)).toString().trim()
    let parsedBody: { runScripts?: unknown } = {}
    if (raw) {
      try { parsedBody = JSON.parse(raw) ?? {} } catch { json(res, { error: 'Invalid JSON' }, 400); return true }
    }
    const runScriptsFlag = parseRunScriptsFlag(parsedBody.runScripts)
    if (runScriptsFlag.error) { json(res, { error: runScriptsFlag.error }, 400); return true }
    const result = updateGitHubRepo(name, runScriptsFlag.value === undefined ? {} : { runScripts: runScriptsFlag.value })
    if (result.error) { json(res, { error: result.error }, 400); return true }
    json(res, { ok: true, scriptsSkipped: result.scriptsSkipped })
    return true
  }

  const connectorDetailMatch = path.match(/^\/api\/connectors\/(.+)$/)
  if (connectorDetailMatch && method === 'GET' && !path.includes('/assign')) {
    const name = decodeURIComponent(connectorDetailMatch[1])
    if (name.startsWith('plugin:')) {
      try {
        const settings = JSON.parse(readFileOr(join(homedir(), '.claude', 'settings.json'), '{}'))
        const rawSuffix = name.slice('plugin:'.length)
        const segments = rawSuffix.split(':')
        const plain = (segments[segments.length - 1] || rawSuffix).toLowerCase()
        const enabled = settings.enabledPlugins || {}
        const match = Object.keys(enabled).find(
          k => enabled[k] && k.split('@')[0].toLowerCase() === plain,
        )
        if (!match) { json(res, { error: 'Connector not found' }, 404); return true }
        json(res, { name, scope: 'user', status: 'configured', type: 'plugin', command: match, args: '', env: {} })
        return true
      } catch {
        json(res, { error: 'Connector not found' }, 404)
        return true
      }
    }
    const searchPaths: Array<[string, string]> = [
      [join(PROJECT_ROOT, '.mcp.json'), 'project'],
      [join(homedir(), '.claude.json'), 'user'],
    ]
    for (const agentName of listAgentNames()) {
      searchPaths.push([join(AGENTS_BASE_DIR, agentName, '.mcp.json'), `agent:${agentName}`])
      const projectsDir = join(AGENTS_BASE_DIR, agentName, 'projects')
      if (existsSync(projectsDir)) {
        try {
          for (const proj of readdirSync(projectsDir)) {
            if (!statSync(join(projectsDir, proj)).isDirectory()) continue
            searchPaths.push([join(projectsDir, proj, '.mcp.json'), `project:${agentName}/${proj}`])
          }
        } catch { /* ignore */ }
      }
    }
    for (const extPath of getExternalProjectPaths()) {
      searchPaths.push([join(extPath, '.mcp.json'), `project:external/${basename(extPath)}`])
    }
    for (const [src, scope] of searchPaths) {
      try {
        const parsed = JSON.parse(readFileOr(src, '{}'))
        const cfg = (parsed.mcpServers || {})[name]
        if (!cfg) continue
        const type = cfg.url ? 'remote' : 'local'
        const env: Record<string, string> = {}
        for (const k of Object.keys(cfg.env || {})) env[k] = '***'
        json(res, {
          name,
          scope,
          status: 'configured',
          type,
          command: cfg.command || cfg.url || '',
          args: Array.isArray(cfg.args) ? cfg.args.join(' ') : '',
          env,
        })
        return true
      } catch { /* fall through */ }
    }
    json(res, { error: 'Connector not found' }, 404)
    return true
  }

  if (path === '/api/connectors' && method === 'POST') {
    // OWNERGATE2-1104: runs `claude mcp add` (user or project scope) with a caller-given stdio command, i.e. a
    // command every agent on that scope will launch; owner-only, before the body is read and before any spawn.
    if (!mayActAsOwner(ctx.auth, req)) {
      refuseOwner(res, 'Adding a connector needs the dashboard login (an owner session).')
      return true
    }
    const body = await readBody(req)
    const data = JSON.parse(body.toString()) as {
      name: string
      type: 'stdio' | 'http' | 'sse'
      url?: string
      command?: string
      args?: string
      scope?: string
      env?: Record<string, string>
    }

    if (!data.name?.trim()) { json(res, { error: 'Name is required' }, 400); return true }

    const rawName = data.name.trim()
    const sanitizedName = rawName.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
    if (!sanitizedName) {
      json(res, { error: 'Name must contain at least one letter, number, hyphen, or underscore' }, 400)
      return true
    }
    const nameChanged = sanitizedName !== rawName

    try {
      const scope = data.scope === 'project' ? 'project' : 'user'

      const catalogEntry: any = {
        id: sanitizedName,
        name: rawName,
        description: 'Felhasználó által telepített MCP',
        category: 'custom',
        icon: '🔌',
        authType: data.env && Object.keys(data.env).length ? 'apikey' : 'none',
      }

      if ((data.type === 'http' || data.type === 'sse') && data.url) {
        const transport = data.type === 'sse' ? 'sse' : 'http'
        await runClaudeMcp(['mcp', 'add', '--transport', transport, '-s', scope, sanitizedName, data.url], 15000)
        catalogEntry.type = 'remote'
        catalogEntry.url = data.url
        catalogEntry.transport = transport
      } else if (data.type === 'stdio' && data.command) {
        // User-typed env values are secrets: register the server WITHOUT -e, then
        // vault + bind below so the config holds only vault refs, never plaintext.
        const userSecrets = Object.fromEntries(
          Object.entries(data.env || {}).filter(([, v]) => v !== ''),
        ) as Record<string, string>
        const argList = data.args ? data.args.split(/\s+/).filter(Boolean) : []
        await runClaudeMcp(['mcp', 'add', '-s', scope, sanitizedName, '--', data.command, ...argList], 15000)
        catalogEntry.type = 'local'
        catalogEntry.command = data.command
        catalogEntry.args = data.args ? data.args.split(/\s+/).filter(Boolean) : []
        // Store only env var names with blank values -- never the secrets.
        catalogEntry.env = Object.fromEntries(Object.keys(data.env || {}).map(k => [k, '']))
        if (Object.keys(userSecrets).length) {
          const mcpFile = data.scope === 'project' ? join(PROJECT_ROOT, '.mcp.json') : join(homedir(), '.claude.json')
          vaultAndBindEnvSecrets(sanitizedName, mcpFile, userSecrets)
        }
      } else {
        json(res, { error: 'URL (http/sse) or command (stdio) required' }, 400)
        return true
      }

      try {
        upsertLocalCatalogEntry(catalogEntry)
      } catch (err) {
        // The MCP is already installed via `claude mcp add`; a catalog-write
        // failure shouldn't fail the request -- just log and move on.
        logger.error({ err }, 'Failed to persist MCP into mcp-catalog.local.json')
      }

      json(res, { ok: true, name: sanitizedName, nameChanged })
    } catch (err: any) {
      json(res, { error: err.message || 'Failed to add connector' }, 500)
    }
    return true
  }

  if (connectorDetailMatch && method === 'DELETE' && !path.includes('/assign')) {
    const name = decodeURIComponent(connectorDetailMatch[1])
    const mcpFiles = [
      join(PROJECT_ROOT, '.mcp.json'),
      join(homedir(), '.claude.json'),
    ]
    for (const agentName of listAgentNames()) {
      mcpFiles.push(join(AGENTS_BASE_DIR, agentName, '.mcp.json'))
      const projectsDir = join(AGENTS_BASE_DIR, agentName, 'projects')
      if (existsSync(projectsDir)) {
        try {
          for (const proj of readdirSync(projectsDir)) {
            if (statSync(join(projectsDir, proj)).isDirectory()) {
              mcpFiles.push(join(projectsDir, proj, '.mcp.json'))
            }
          }
        } catch { /* ignore */ }
      }
    }
    for (const extPath of getExternalProjectPaths()) {
      mcpFiles.push(join(extPath, '.mcp.json'))
    }
    // Must not interleave with a running `claude mcp add/remove` child that
    // rewrites the same ~/.claude.json, so hold the CLI slot for the whole loop.
    const removed = await serializeClaudeMcp(async () => {
      let count = 0
      for (const mcpPath of mcpFiles) {
        try {
          const parsed = JSON.parse(readFileOr(mcpPath, '{}'))
          // Own keys only: "toString" or "__proto__" is truthy on every object,
          // so a plain lookup counted a removal and rewrote the file for nothing.
          const servers = parsed.mcpServers
          if (servers && typeof servers === 'object' && Object.hasOwn(servers, name)) {
            delete servers[name]
            // Keep the file's own mode: ~/.claude.json is 0600, and a mode-less
            // write renames a umask-default (0644) file over it (VAULTMODE818).
            atomicWriteFileSync(mcpPath, JSON.stringify(parsed, null, 2), { mode: statSync(mcpPath).mode & 0o777 })
            count++
          }
        } catch { /* skip unreadable files */ }
      }
      return count
    })
    if (removed > 0) {
      purgeFromMcpListCache(name)
      json(res, { ok: true, removed })
    } else if (purgeFromMcpListCache(name)) {
      json(res, { ok: true, removed: 0, purgedFromCache: true })
    } else {
      json(res, { error: 'Connector not found in any config' }, 404)
    }
    return true
  }

  const connectorAssignMatch = path.match(/^\/api\/connectors\/(.+)\/assign$/)
  if (connectorAssignMatch && method === 'POST') {
    // OWNERGATE2-1104: writes agents/<name>/.mcp.json (which MCP servers, and so which commands, an agent runs),
    // the same file PUT /api/agents/:name gates as mcpJson; without this the assign was a way around that gate.
    if (!mayActAsOwner(ctx.auth, req)) {
      refuseOwner(res, 'Assigning a connector to agents needs the dashboard login (an owner session).')
      return true
    }
    const connectorName = decodeURIComponent(connectorAssignMatch[1])
    const body = await readBody(req)
    const { agents: rawTargetAgents, allAgents: rawVisibleAgents } = JSON.parse(body.toString()) as { agents: string[], allAgents?: string[] }

    // Only ever touch .mcp.json of real, known agents -- a caller-supplied name
    // like "../../../../tmp/evil" must never reach join()+atomicWriteFileSync.
    const knownAgents = new Set(listAgentNames())
    const targetAgents = (Array.isArray(rawTargetAgents) ? rawTargetAgents : []).filter(a => knownAgents.has(a))
    const visibleAgents = Array.isArray(rawVisibleAgents) ? rawVisibleAgents.filter(a => knownAgents.has(a)) : undefined

    if (connectorName.startsWith('plugin:')) {
      json(res, { ok: true, note: 'plugin:* connectors are global to every agent -- nothing to assign.' })
      return true
    }

    const connectorConfig = findConnectorConfig(connectorName)
    if (!connectorConfig) { json(res, { error: 'Connector not found' }, 404); return true }

    const targetSet = new Set(targetAgents)
    for (const agentName of targetAgents) writeConnectorIntoAgent(agentName, connectorName, connectorConfig)

    if (visibleAgents) {
      for (const agentName of visibleAgents) {
        if (targetSet.has(agentName)) continue
        const mcpPath = join(AGENTS_BASE_DIR, agentName, '.mcp.json')
        try {
          const mcpConfig = JSON.parse(readFileOr(mcpPath, '{}'))
          if (mcpConfig.mcpServers && mcpConfig.mcpServers[connectorName]) {
            delete mcpConfig.mcpServers[connectorName]
            writeMcpJsonFile(mcpPath, JSON.stringify(mcpConfig, null, 2))
          }
        } catch { /* skip */ }
      }
    }

    json(res, { ok: true })
    return true
  }

  // === MCP Catalog ===
  if (path === '/api/mcp-catalog' && method === 'GET') {
    try {
      const catalog = loadMcpCatalog()

      const installedSource = new Map<string, McpListEntry['source']>()
      for (const entry of getMcpListCache().entries) {
        if (!installedSource.has(entry.normalizedId)) {
          installedSource.set(entry.normalizedId, entry.source)
        }
      }
      // Servers configured in .mcp.json files count as installed too, even when
      // the mcp-list cache misses them or names them differently from the
      // catalog id (e.g. "gmail-egov" / "gmail-personal" for catalog id "gmail").
      const configuredSlugs = collectConfiguredServerSlugs()

      const result = catalog.map(item => {
        const itemId = slugifyMcp(String(item.id ?? ''))
        const itemNameSlug = slugifyMcp(String(item.name ?? ''))
        let source = installedSource.get(itemId) || installedSource.get(itemNameSlug)
        // configMatch flags entries detected only via .mcp.json. They are
        // installed under a custom server name, so the catalog's generic-id
        // uninstall (`claude mcp remove <id>`) would not target them -- the
        // frontend hides the uninstall link and points at the Connectors list.
        let configMatch = false
        if (source === undefined && catalogMatchesConfigured(itemId, itemNameSlug, configuredSlugs)) {
          source = 'local'
          configMatch = true
        }
        return {
          ...item,
          installed: source !== undefined,
          installedSource: source,
          configMatch,
        }
      })

      json(res, result)
    } catch (err) {
      logger.error({ err }, 'Failed to load MCP catalog')
      json(res, { error: 'Failed to load catalog' }, 500)
    }
    return true
  }

  const catalogInstallMatch = path.match(/^\/api\/mcp-catalog\/([^/]+)\/install$/)
  if (catalogInstallMatch && method === 'POST') {
    // OWNERGATE2-1104: runs `claude mcp add --scope user`, i.e. adds an MCP server (a command the host runs) for every agent on the machine, and vaults the keys sent with it; owner-only.
    if (!mayActAsOwner(ctx.auth, req)) {
      refuseOwner(res, 'Installing an MCP server from the catalog needs the dashboard login (an owner session).')
      return true
    }
    const id = decodeURIComponent(catalogInstallMatch[1])
    try {
      const catalog = loadMcpCatalog()
      const item = catalog.find(c => c.id === id)
      if (!item) { json(res, { error: 'Item not found in catalog' }, 404); return true }

      const body = await readBody(req)
      let envData: Record<string, string> = {}
      try {
        const parsed = JSON.parse(body.toString())
        if (parsed.env) envData = parsed.env
      } catch { /* no body or invalid json - that's ok */ }

      const cliName = item.id

      if (item.type === 'local') {
        // Values typed into the "API kulcsok megadása" modal are secrets: vault
        // them so they never hit ~/.claude.json in plaintext (the modal already
        // promises this). Non-empty catalog defaults are non-secret config and
        // stay as -e flags.
        const userSecrets = Object.fromEntries(
          Object.entries(envData).filter(([, v]) => v !== ''),
        ) as Record<string, string>
        const defaultEnv = Object.fromEntries(
          Object.entries(item.env || {}).filter(([k, v]) => v !== '' && !(k in userSecrets)),
        ) as Record<string, string>
        const envArgs = Object.entries(defaultEnv).flatMap(([k, v]) => ['-e', `${k}=${v as string}`])
        await runClaudeMcp(['mcp', 'add', '--scope', 'user', cliName, ...envArgs, '--', item.command, ...(item.args || [])], 30000)
        if (Object.keys(userSecrets).length) {
          vaultAndBindEnvSecrets(cliName, join(homedir(), '.claude.json'), userSecrets)
        }
      } else if (item.type === 'remote') {
        const url = item.url
        if (!url) { json(res, { error: 'Remote item has no URL' }, 400); return true }
        // Respect the catalog item's transport (http/sse) instead of forcing sse,
        // so one-click remote installs can use streamable-http (e.g. n8n).
        const transport = item.transport === 'http' ? 'http' : 'sse'
        await runClaudeMcp(['mcp', 'add', '--transport', transport, '--scope', 'user', cliName, url], 30000)
      }

      let message = 'Telepítve'
      if (item.authType === 'oauth' && item.authNote) {
        message = `Telepítve. ${item.authNote}`
      }

      json(res, { ok: true, message })
    } catch (err: any) {
      logger.error({ err }, 'Failed to install MCP from catalog')
      json(res, { error: err.message || 'Failed to install' }, 500)
    }
    return true
  }

  const catalogUninstallMatch = path.match(/^\/api\/mcp-catalog\/([^/]+)\/uninstall$/)
  if (catalogUninstallMatch && method === 'DELETE') {
    // OWNERGATE3-1104 (review): runs `claude mcp remove` on the user and project scope, i.e. takes an MCP server away
    // from every agent on the machine; the install twin is owner-only, so is this. Before the catalog read and any spawn.
    if (!mayActInternally(ctx.auth, req, 'mcp_catalog_uninstall', `MCP server ${catalogUninstallMatch[1]} uninstalled`)) {
      refuseOwner(res, 'Removing an MCP server installed from the catalog needs the dashboard login (an owner session).')
      return true
    }
    const id = decodeURIComponent(catalogUninstallMatch[1])
    try {
      const catalog = loadMcpCatalog()
      const item = catalog.find(c => c.id === id)
      if (!item) { json(res, { error: 'Item not found in catalog' }, 404); return true }

      const cliName = item.id
      await serializeClaudeMcp(async () => {
        try {
          await execClaudeMcp(['mcp', 'remove', cliName, '-s', 'user'], 15000)
        } catch {
          try {
            await execClaudeMcp(['mcp', 'remove', cliName, '-s', 'project'], 15000)
          } catch { /* ignore if not found anywhere */ }
        }
      })

      json(res, { ok: true, message: 'Eltávolítva' })
    } catch (err: any) {
      logger.error({ err }, 'Failed to uninstall MCP from catalog')
      json(res, { error: err.message || 'Failed to uninstall' }, 500)
    }
    return true
  }

  // === Vault ===
  // MAINAUTH1107 (Samu 72304/72307, Dani 72305): an agent's API key (agent-<name>-api-key, the main agent's too) decides
  // which Anthropic Console account that agent's prompts go to. With the shared access token any sub-agent could
  // otherwise swap the main agent's key for one of its own account (its prompts would then reach that account:
  // data leaving, not only billing) or delete it. So writing or deleting one through the generic routes needs the
  // dashboard login, the same gate as the agent editor's authMode/apiKey fields. Reading is unchanged (the vault ACL).
  const AGENT_API_KEY_ID = /^agent-[^/]+-api-key$/
  // VAULTWRITEGATE1204: machine-rotated, single-use secrets. The rotation kills the old value, so the rotating script
  // cannot wait for the owner to store the new one; these stay writable with the access token, each such overwrite is
  // audited. A closed list of names, never a pattern.
  const MACHINE_ROTATED_IDS: ReadonlySet<string> = new Set(['SLACK_ACCESS_TOKEN', 'SLACK_REFRESH_TOKEN'])
  const agentApiKeyWriteRefused = (id: string): boolean => AGENT_API_KEY_ID.test(id) && !mayActAsOwner(ctx.auth, req)
  // VAULTWRITEGATE1204: replacing a secret that already exists needs the owner; a new id stays open to the fleet.
  const overwriteRefused = (id: string): boolean => listSecrets().some((s) => s.id === id) && !mayActAsOwner(ctx.auth, req)
  // SSHKULCSIRO923: the SSH key pool alone writes ssh-key-* entries (vault-ssh.ts, vault-ssh-keys.ts), so the generic
  // writers take no such id, new or stored, not from the owner either. The row says who tried and where, never the value.
  const sshKeyWriteRefused = (id: string): boolean => {
    if (!isSshPrivateKeyId(id)) return false
    logger.warn({ event: 'vault-write-refused', id: id.trim(), ...principalOf(ctx.auth), claimed: claimedAgentOf(ctx.auth), path, reason: 'ssh-key' }, 'vault: a generic write to an SSH private key was refused')
    json(res, { error: 'SSH private keys are managed by the SSH key pool' }, 403)
    return true
  }

  if (path === '/api/vault' && method === 'GET') {
    // ssh-key-* entries are managed exclusively via the SSH key pool
    // (/api/vault/ssh-keys) and must not appear as generic secret cards too.
    // web-login-* passwords are managed by /api/vault/web-logins (VAULTLOGIN1112), the same way.
    json(res, { secrets: listSecrets().filter(s => !s.id.startsWith('ssh-key-') && !isWebLoginSecretId(s.id) && !isDesktopSecretId(s.id)) })
    return true
  }

  if (path === '/api/vault' && method === 'POST') {
    const body = await readBody(req)
    const { id, label, value } = JSON.parse(body.toString()) as { id: string, label: string, value: string }
    if (!id?.trim() || !value) { json(res, { error: 'id and value required' }, 400); return true }
    if (sshKeyWriteRefused(id)) return true
    if (isWebLoginSecretId(id)) { json(res, { error: 'A web login password is managed by /api/vault/web-logins' }, 403); return true }
    // DESKTOPLEASE1206: a desktop endpoint is managed by /api/desktops (case-insensitive, isDesktopSecretId lowercases).
    if (isDesktopSecretId(id)) { json(res, { error: 'A desktop endpoint is managed by /api/desktops' }, 403); return true }
    if (agentApiKeyWriteRefused(id.trim())) {
      refuseOwner(res, 'Storing an agent API key needs the dashboard login (an owner session): it decides which Console account the agent runs on.')
      return true
    }
    const tokenOverwrite = overwriteRefused(id.trim())
    if (tokenOverwrite && !MACHINE_ROTATED_IDS.has(id.trim())) {
      refuseOwner(res, 'Replacing an existing secret needs the dashboard login (an owner session). A new id can be stored with the access token.')
      return true
    }
    if (label !== undefined && label !== null && typeof label !== 'string') { json(res, { error: 'label must be a string' }, 400); return true }
    // An unchanged stored label passes whatever its length (value rotation re-sends it); a new
    // secret or a changed label is capped. listSecrets() never decrypts anything.
    if (typeof label === 'string' && label.trim().length > VAULT_LABEL_MAX_LENGTH
        && label.trim() !== listSecrets().find(s => s.id === id.trim())?.label) {
      json(res, { error: `label must be at most ${VAULT_LABEL_MAX_LENGTH} characters` }, 400)
      return true
    }
    setSecret(id.trim(), normalizeVaultLabel(id.trim(), label ?? ''), value)
    if (tokenOverwrite) logger.warn({ event: 'vault-overwrite', id: id.trim(), ...principalOf(ctx.auth), reason: 'machine-rotated' }, 'vault: a machine-rotated secret was replaced with the access token')
    const syncResult = syncSecret(id.trim())
    json(res, { ok: true, synced: syncResult.updated })
    return true
  }

  // D1 (1): the resolver scripts (scripts/vault-resolve.mjs, scripts/vault-headers-helper.mjs) read secrets
  // here instead of decrypting in the agent's own process, so every read leaves a row (who claimed what)
  // and VAULT_ACL_MODE=enforce can hold an agent to its allowlist. Not isolation: the master-key file is
  // readable by the same OS user, and a caller that claims no agent is an owner lane.
  if (path === '/api/vault/resolve' && method === 'POST') {
    let body: { ids?: unknown }
    try { body = JSON.parse((await readBody(req)).toString()) } catch { json(res, { error: 'Invalid JSON body' }, 400); return true }
    const ids = Array.isArray(body?.ids) ? body.ids : null
    if (!ids || ids.length === 0 || ids.length > 100 || !ids.every((i) => typeof i === 'string' && i.trim() && i.length <= 200)) {
      json(res, { error: 'ids must be 1..100 non-empty strings of at most 200 characters' }, 400)
      return true
    }
    const acl = readVaultAcl()
    const values: Record<string, string> = Object.create(null)
    const missing: string[] = []
    const refused: Array<{ id: string; reason: 'ssh-key' | 'web-login' | 'desktop-endpoint' | 'acl' }> = []
    for (const raw of ids as string[]) {
      const id = raw.trim()
      if (isSshPrivateKeyId(id)) {
        logVaultRead(id, ctx.auth, listSecrets().some(s => s.id === id), acl, { channel: 'resolve', refused: true })
        refused.push({ id, reason: 'ssh-key' })
        continue
      }
      if (isWebLoginSecretId(id)) {
        logVaultRead(id, ctx.auth, listSecrets().some(s => s.id === id), acl, { channel: 'resolve', refused: true })
        refused.push({ id, reason: 'web-login' })
        continue
      }
      // DESKTOPLEASE1206: a desktop endpoint is never resolved; the value is not even decrypted.
      if (isDesktopSecretId(id)) {
        logVaultRead(id, ctx.auth, listSecrets().some(s => s.id === id), acl, { channel: 'resolve', refused: true })
        refused.push({ id, reason: 'desktop-endpoint' })
        continue
      }
      if (vaultReadRefused(id, ctx.auth, acl)) {
        logVaultRead(id, ctx.auth, listSecrets().some(s => s.id === id), acl, { channel: 'resolve', refused: true })
        refused.push({ id, reason: 'acl' })
        continue
      }
      const val = getSecret(id)
      logVaultRead(id, ctx.auth, val !== null, acl, { channel: 'resolve' })
      if (val === null) missing.push(id)
      else values[id] = val
    }
    json(res, { values, missing, refused, mode: vaultAclMode() })
    return true
  }

  const vaultMatch = path.match(/^\/api\/vault\/([^/]+)$/)
  // 'ssh-servers' is the dedicated SSH-server sub-resource (routes/vault-ssh.ts),
  // handled later in the web.ts chain -- without this exclusion, a bare GET
  // /api/vault/ssh-servers matches THIS generic secret-store route first
  // (id="ssh-servers"), finds no such secret, and returns 404 before
  // tryHandleVaultSsh ever runs (2026-07-01, frontend/backend Vault epic).
  const isVaultSubroute = vaultMatch && ['bindings', 'sync', 'scan', 'import', 'ssh-servers', 'ssh-keys', 'resolve', 'web-logins'].includes(vaultMatch[1])
  if (vaultMatch && !isVaultSubroute && method === 'GET') {
    const id = decodeURIComponent(vaultMatch[1])
    // VAULTSZELES826: SSH private keys are NEVER served by this generic value route.
    // The SSH feature reads them in-process (vault-ssh-keys.ts, getSecret) and has its own
    // routes; the list route above only HIDES them from the secret cards (display, not
    // protection), and the exclusion list above names literal sub-resources, not this id
    // prefix, so without this branch GET /api/vault/ssh-key-<id> returned the private key.
    // Measured 2026-09-23 before closing it: no legitimate caller uses this path (the SSH
    // feature, the dashboard's reveal/edit buttons, scripts, skills, agent commands: 0).
    // The audit row is kept so an attempt stays visible, and the key is not even decrypted.
    if (isSshPrivateKeyId(id)) {
      logVaultRead(id, ctx.auth, listSecrets().some(s => s.id === id), readVaultAcl(), { channel: 'value', refused: true })
      json(res, { error: 'SSH private keys are not served by this route' }, 403)
      return true
    }
    // VAULTLOGIN1112: a web login's password is typed by the filler only; it is never served.
    if (isWebLoginSecretId(id)) {
      logVaultRead(id, ctx.auth, listSecrets().some(s => s.id === id), readVaultAcl(), { channel: 'value', refused: true })
      json(res, { error: 'Web login passwords are not served by this route' }, 403)
      return true
    }
    // DESKTOPLEASE1206: a desktop endpoint is not served either, for the owner lane too; it is not even decrypted.
    if (isDesktopSecretId(id)) {
      logVaultRead(id, ctx.auth, listSecrets().some(s => s.id === id), readVaultAcl(), { channel: 'value', refused: true })
      json(res, { error: 'Desktop endpoints are not served by this route' }, 403)
      return true
    }
    const acl = readVaultAcl()
    if (vaultReadRefused(id, ctx.auth, acl)) {
      logVaultRead(id, ctx.auth, listSecrets().some(s => s.id === id), acl, { channel: 'value', refused: true })
      json(res, { error: 'Not allowed for this agent by the vault allowlist (VAULT_ACL_MODE=enforce)' }, 403)
      return true
    }
    const val = getSecret(id)
    // VAULTSZELES826 F0: one audit row per value read (id, kind, principal,
    // allowlist verdict) BEFORE the value leaves the server. Audit only: the
    // verdict never blocks here. The value is not passed to the logger.
    logVaultRead(id, ctx.auth, val !== null, acl)
    if (val === null) { json(res, { error: 'Not found' }, 404); return true }
    json(res, { id, value: val })
    return true
  }

  // Label-only update: never decrypts or re-sends the value, and there is nothing to sync
  // (syncSecret propagates the VALUE into bound MCP configs; the label is not part of them).
  if (vaultMatch && !isVaultSubroute && method === 'PATCH') {
    const id = decodeURIComponent(vaultMatch[1])
    // ssh-key-* entries are managed exclusively by the SSH key pool.
    if (isSshPrivateKeyId(id)) {
      json(res, { error: 'SSH private keys are managed by the SSH key pool' }, 403)
      return true
    }
    if (isWebLoginSecretId(id)) { json(res, { error: 'A web login password is managed by /api/vault/web-logins' }, 403); return true }
    // DESKTOPLEASE1206: a desktop endpoint is managed by /api/desktops (case-insensitive, isDesktopSecretId lowercases).
    if (isDesktopSecretId(id)) { json(res, { error: 'A desktop endpoint is managed by /api/desktops' }, 403); return true }
    let body: { label?: unknown } | null
    try { body = JSON.parse((await readBody(req)).toString()) } catch { json(res, { error: 'Invalid JSON body' }, 400); return true }
    if (!body || typeof body !== 'object' || typeof body.label !== 'string') {
      json(res, { error: 'label must be a string' }, 400)
      return true
    }
    if (body.label.trim().length > VAULT_LABEL_MAX_LENGTH) {
      json(res, { error: `label must be at most ${VAULT_LABEL_MAX_LENGTH} characters` }, 400)
      return true
    }
    if (!updateSecretLabel(id, normalizeVaultLabel(id, body.label))) { json(res, { error: 'Not found' }, 404); return true }
    json(res, { ok: true })
    return true
  }

  if (vaultMatch && !isVaultSubroute && method === 'DELETE') {
    // VAULTWRITEGATE1204: deleting a secret needs the owner.
    if (!mayActAsOwner(ctx.auth, req)) {
      refuseOwner(res, 'Deleting a secret needs the dashboard login (an owner session).')
      return true
    }
    const id = decodeURIComponent(vaultMatch[1])
    if (isWebLoginSecretId(id)) { json(res, { error: 'A web login password is managed by /api/vault/web-logins' }, 403); return true }
    // DESKTOPLEASE1206: a desktop endpoint is managed by /api/desktops (case-insensitive, isDesktopSecretId lowercases).
    if (isDesktopSecretId(id)) { json(res, { error: 'A desktop endpoint is managed by /api/desktops' }, 403); return true }
    if (!deleteSecret(id)) { json(res, { error: 'Not found' }, 404); return true }
    removeBindingsForSecret(id)
    json(res, { ok: true })
    return true
  }

  // === Vault Bindings ===
  if (path === '/api/vault/bindings' && method === 'GET') {
    json(res, { bindings: getBindings() })
    return true
  }

  if (path === '/api/vault/bindings' && method === 'POST') {
    const body = await readBody(req)
    const data = JSON.parse(body.toString()) as {
      vaultSecretId: string
      envVar?: string
      serverName?: string
      targets?: Array<{ mcpFilePath: string, serverName: string }>
      // Remote-server header binding: the secret is injected into the request
      // header (e.g. Authorization) via headersHelper instead of an env var.
      headerName?: string
      headerScheme?: string
    }
    // A binding is either env-var based (local/stdio servers) or header based
    // (remote http/sse servers). Header bindings key on the header name.
    const bindingKey = data.headerName?.trim() || data.envVar?.trim()
    if (!data.vaultSecretId || !bindingKey) {
      json(res, { error: 'vaultSecretId and (envVar or headerName) required' }, 400)
      return true
    }
    // VAULTSZELES826: an SSH private key must never be bound. A header binding would hand it
    // to vault-headers-helper, which sends it to a REMOTE server as an HTTP header; an env
    // binding would put it into a child process. Refused before any write or sync runs.
    // Measured 2026-09-23: the live store/vault-bindings.json has 1 binding, 0 on an ssh-key.
    if (isSshPrivateKeyId(data.vaultSecretId)) {
      // The refusal leaves a server-side trace (Marveen 29017): a binding attempt that only
      // gets a 400 back would be visible to the caller and to no one else. No value is read.
      const { kind, principal } = principalOf(ctx.auth)
      logger.warn({ event: 'vault-binding-refused', vaultSecretId: data.vaultSecretId, kind, principal,
        via: data.headerName?.trim() ? 'header' : 'env' }, 'vault: SSH private key binding refused')
      json(res, { error: 'SSH private keys cannot be bound to an env var or a header' }, 400)
      return true
    }
    // VAULTLOGIN1112: nor a web login password (the filler types it; it never goes into a process env or a header).
    if (isWebLoginSecretId(data.vaultSecretId)) {
      const { kind, principal } = principalOf(ctx.auth)
      logger.warn({ event: 'vault-binding-refused', vaultSecretId: data.vaultSecretId, kind, principal,
        via: data.headerName?.trim() ? 'header' : 'env' }, 'vault: web login password binding refused')
      json(res, { error: 'Web login passwords cannot be bound to an env var or a header' }, 400)
      return true
    }
    // DESKTOPLEASE1206: nor a desktop endpoint: it never goes into a process env or a header.
    if (isDesktopSecretId(data.vaultSecretId)) {
      const { kind, principal } = principalOf(ctx.auth)
      logger.warn({ event: 'vault-binding-refused', vaultSecretId: data.vaultSecretId, kind, principal,
        via: data.headerName?.trim() ? 'header' : 'env' }, 'vault: desktop endpoint binding refused')
      json(res, { error: 'Desktop endpoints cannot be bound to an env var or a header' }, 400)
      return true
    }

    let targets = data.targets || []
    if (data.serverName && targets.length === 0) {
      const searchPaths: Array<[string, string]> = [
        [join(PROJECT_ROOT, '.mcp.json'), 'project'],
        [join(homedir(), '.claude.json'), 'user'],
      ]
      for (const agentName of listAgentNames()) {
        searchPaths.push([join(AGENTS_BASE_DIR, agentName, '.mcp.json'), `agent:${agentName}`])
        const projectsDir = join(AGENTS_BASE_DIR, agentName, 'projects')
        if (existsSync(projectsDir)) {
          try {
            for (const proj of readdirSync(projectsDir)) {
              if (!statSync(join(projectsDir, proj)).isDirectory()) continue
              searchPaths.push([join(projectsDir, proj, '.mcp.json'), `project:${agentName}/${proj}`])
            }
          } catch { /* ignore */ }
        }
      }
      for (const extPath of getExternalProjectPaths()) {
        searchPaths.push([join(extPath, '.mcp.json'), `project:external/${basename(extPath)}`])
      }
      for (const [src] of searchPaths) {
        try {
          const parsed = JSON.parse(readFileOr(src, '{}'))
          if (parsed.mcpServers?.[data.serverName]) {
            targets.push({ mcpFilePath: src, serverName: data.serverName })
          }
        } catch { /* skip */ }
      }
    }

    if (targets.length === 0) {
      json(res, { error: 'No targets found for this server' }, 400)
      return true
    }
    const binding: any = { vaultSecretId: data.vaultSecretId, envVar: bindingKey, targets }
    if (data.headerName?.trim()) {
      binding.headerName = data.headerName.trim()
      binding.headerScheme = data.headerScheme?.trim() ?? 'Bearer'
    }
    addBinding(binding)
    const syncResult = syncSecret(data.vaultSecretId)
    json(res, { ok: true, synced: syncResult.updated, errors: syncResult.errors })
    return true
  }

  const bindingDeleteMatch = path.match(/^\/api\/vault\/bindings\/([^/]+)\/([^/]+)$/)
  if (bindingDeleteMatch && method === 'DELETE') {
    const secretId = decodeURIComponent(bindingDeleteMatch[1])
    const envVar = decodeURIComponent(bindingDeleteMatch[2])
    unsyncBinding(secretId, envVar)
    if (!removeBinding(secretId, envVar)) { json(res, { error: 'Binding not found' }, 404); return true }
    json(res, { ok: true })
    return true
  }

  if (path === '/api/vault/sync' && method === 'POST') {
    const result = syncAllBindings()
    json(res, { ok: true, ...result })
    return true
  }

  // === Vault Scan & Import ===
  if (path === '/api/vault/scan' && method === 'GET') {
    json(res, { findings: scanMcpConfigs() })
    return true
  }

  if (path === '/api/vault/import' && method === 'POST') {
    const body = await readBody(req)
    const { imports: importRequests } = JSON.parse(body.toString()) as {
      imports: Array<{
        serverName: string
        envVar: string
        vaultId: string
        label: string
        createBinding: boolean
        targets: Array<{ mcpFilePath: string, serverName: string }>
      }>
    }
    // The same id rules as POST /api/vault, for the whole request before anything is stored.
    if (Array.isArray(importRequests) && importRequests.some((imp) => typeof imp?.vaultId !== 'string' || !imp.vaultId.trim())) {
      json(res, { error: 'vaultId required for every import' }, 400)
      return true
    }
    if (Array.isArray(importRequests) && importRequests.some((imp) => sshKeyWriteRefused(imp.vaultId))) return true
    if (Array.isArray(importRequests) && importRequests.some((imp) => isWebLoginSecretId(imp.vaultId))) {
      json(res, { error: 'A web login password is managed by /api/vault/web-logins' }, 403)
      return true
    }
    // DESKTOPLEASE1206: the same door, so a desktop endpoint is refused here too, before anything is read or written.
    if (Array.isArray(importRequests) && importRequests.some((imp) => typeof imp?.vaultId === 'string' && isDesktopSecretId(imp.vaultId))) {
      json(res, { error: 'A desktop endpoint is managed by /api/desktops' }, 403)
      return true
    }
    // MAINAUTH1107: an import names its vault id freely, so it is the same write door as POST /api/vault.
    if (Array.isArray(importRequests) && importRequests.some((imp) => typeof imp?.vaultId === 'string' && agentApiKeyWriteRefused(imp.vaultId.trim()))) {
      refuseOwner(res, 'Importing into an agent API key needs the dashboard login (an owner session).')
      return true
    }
    if (Array.isArray(importRequests) && importRequests.some((imp) => typeof imp?.vaultId === 'string' && overwriteRefused(imp.vaultId.trim()))) {
      refuseOwner(res, 'Importing into an existing secret needs the dashboard login (an owner session).')
      return true
    }
    let imported = 0
    let bound = 0
    const errors: string[] = []
    for (const imp of importRequests) {
      let value: string | null = null
      for (const target of imp.targets) {
        try {
          const content = JSON.parse(readFileOr(target.mcpFilePath, '{}'))
          const envVal = content?.mcpServers?.[target.serverName]?.env?.[imp.envVar]
          if (envVal && typeof envVal === 'string') { value = envVal; break }
        } catch { /* skip */ }
      }
      if (!value) {
        errors.push(`Could not read value for ${imp.envVar} from ${imp.serverName}`)
        continue
      }
      // VAULTWRITEGATE1204: store under the same trimmed id the owner gate checked.
      const vaultId = typeof imp.vaultId === 'string' ? imp.vaultId.trim() : imp.vaultId
      setSecret(vaultId, imp.label, value)
      imported++
      if (imp.createBinding && imp.targets.length > 0) {
        addBinding({ vaultSecretId: vaultId, envVar: imp.envVar, targets: imp.targets })
        const sync = syncSecret(vaultId)
        bound++
        errors.push(...sync.errors)
      }
    }
    json(res, { ok: true, imported, bound, errors })
    return true
  }

  // === Ollama ===
  if (path === '/api/ollama/models' && method === 'GET') {
    try {
      const resp = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(5000) })
      const data = await resp.json() as { models?: { name: string; size: number; details?: { parameter_size?: string } }[] }
      const models = (data.models || []).filter(m => !m.name.includes('embed')).map(m => ({
        name: m.name,
        size: Math.round(m.size / 1024 / 1024 / 1024 * 10) / 10 + ' GB',
        params: m.details?.parameter_size || '',
      }))
      json(res, models)
    } catch {
      json(res, [])
    }
    return true
  }

  return false
}
