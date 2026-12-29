// STAMPMODE1224: the .claude.json of a per-user agent (runAsUser) starts as a copy of the owner's, and an earlier version
// left it closed to the agent. What is the owner's own is taken out before the agent gets a file it can read. Every router
// step that writes such a file reads it here, so taking out and opening are one write.
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { logger } from '../logger.js'
import { filterInheritableMcpServers, readInheritableMcpServerNames } from './mcp-inheritance.js'

const OWNERS_KEYS = ['primaryApiKey', 'customApiKeyResponses', 'projects', 'githubRepoPaths', 'summonSidKey']
const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** Takes the owner's own parts out of `data`. `path` is for the log, which gets names only, never a value. */
export function dropOwnersParts(data: Record<string, unknown>, path: string): void {
  const keys = OWNERS_KEYS.filter((key) => key in data)
  for (const key of keys) delete data[key]
  let servers: string[] = []
  if (isPlainObject(data.mcpServers)) {
    const { kept, dropped } = filterInheritableMcpServers(data.mcpServers, readInheritableMcpServerNames())
    data.mcpServers = kept
    servers = dropped
  } else delete data.mcpServers
  if (keys.length > 0 || servers.length > 0) {
    logger.info({ path, keys, servers }, 'isolated-config: a per-user agent\'s .claude.json goes without these; a server it needs has to be given to it again (STAMPMODE1224)')
  }
}

/** The text of a per-user agent's .claude.json for a write that opens it to the agent. A file the agent can read already,
 *  or its own one, as it is; the router's closed one without the owner's parts. Throws on anything but the agent's own
 *  regular file. A text that is not JSON comes back as it is, for the caller to refuse. */
export function readClaudeJsonForAgent(path: string): string {
  // Rights and content from the same opened file: the agent can write this dir, so the name may be another file by now.
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
  let text: string
  try {
    const file = fstatSync(fd)
    if (!file.isFile() || file.nlink !== 1) throw new Error('not the agent\'s own regular file')
    text = readFileSync(fd, 'utf-8')
    const readable = file.gid === lstatSync(dirname(path)).gid ? 0o040 : 0o004
    if (file.uid !== process.getuid!() || (file.mode & readable) !== 0) return text
  } finally { closeSync(fd) }
  let data: unknown
  try { data = JSON.parse(text) } catch { return text }
  if (!isPlainObject(data)) throw new Error('.claude.json is not a JSON object')
  dropOwnersParts(data, path)
  return JSON.stringify(data, null, 2) + '\n'
}
