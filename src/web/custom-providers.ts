// Only Anthropic-Messages-compatible endpoints are supported (/v1/messages).
// Pure OpenAI endpoints require a translation proxy (out of scope).
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROJECT_ROOT } from '../config.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { isLoopbackHost } from './loopback-host.js'

const PROVIDERS_PATH = join(PROJECT_ROOT, 'store', 'custom-providers.json')

export type AuthHeaderType = 'x-api-key' | 'Bearer' | 'none'

export interface CustomProviderDef {
  id: string
  label: string
  baseUrl: string
  authHeader: AuthHeaderType
  vaultKey: string | null
  /**
   * Set on a read, never stored: the saved address is not used as it stands. 'extra': it held more than an address,
   * baseUrl is the address alone. 'unusable': it is no address a save would take, baseUrl is empty and a launch is refused.
   */
  addressIssue?: 'extra' | 'unusable'
}

interface ProvidersStore {
  providers: CustomProviderDef[]
}

function loadStore(): ProvidersStore {
  if (!existsSync(PROVIDERS_PATH)) return { providers: [] }
  try {
    return JSON.parse(readFileSync(PROVIDERS_PATH, 'utf-8')) as ProvidersStore
  } catch {
    return { providers: [] }
  }
}

function saveStore(store: ProvidersStore): void {
  atomicWriteFileSync(PROVIDERS_PATH, JSON.stringify(store, null, 2))
}

// Characters an address never needs; saving and reading both refuse them.
// eslint-disable-next-line no-useless-escape
const NOT_IN_ADDRESS = /["$`\\;|&(){}<>'\s]/

// A base URL holds the address alone; the key belongs in the Vault. "?" and "#" count in the raw text: an empty one
// is gone from the parsed URL.
function holdsMoreThanAddress(raw: string, url: URL): boolean {
  return url.username !== '' || url.password !== '' || /[?#]/.test(raw)
}

// Every read goes through here, so no caller can get the saved text itself when it is not a plain address. The file
// stays as the owner saved it until the owner saves the provider again.
function withUsableAddress(stored: CustomProviderDef): CustomProviderDef {
  const { addressIssue: _never, ...def } = stored
  const raw = typeof def.baseUrl === 'string' ? def.baseUrl.trim() : ''
  let url: URL
  try { url = new URL(raw) } catch { return { ...def, baseUrl: '', addressIssue: 'unusable' } }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ...def, baseUrl: '', addressIssue: 'unusable' }
  const more = holdsMoreThanAddress(raw, url)
  const path = url.pathname === '/' ? '' : url.pathname
  const baseUrl = more ? `${url.protocol}//${url.host}${path}` : raw
  if (NOT_IN_ADDRESS.test(baseUrl)) return { ...def, baseUrl: '', addressIssue: 'unusable' }
  return more ? { ...def, baseUrl, addressIssue: 'extra' } : { ...def, baseUrl }
}

export function listCustomProviders(): CustomProviderDef[] {
  return loadStore().providers.map(withUsableAddress)
}

export function loadCustomProvider(id: string): CustomProviderDef | null {
  const stored = loadStore().providers.find(p => p.id === id)
  return stored ? withUsableAddress(stored) : null
}

export function saveCustomProvider(def: CustomProviderDef): void {
  const store = loadStore()
  const idx = store.providers.findIndex(p => p.id === def.id)
  if (idx >= 0) {
    store.providers[idx] = def
  } else {
    store.providers.push(def)
  }
  saveStore(store)
}

export function deleteCustomProvider(id: string): boolean {
  const store = loadStore()
  const before = store.providers.length
  store.providers = store.providers.filter(p => p.id !== id)
  if (store.providers.length === before) return false
  saveStore(store)
  return true
}

const VALID_AUTH_HEADERS = new Set<AuthHeaderType>(['x-api-key', 'Bearer', 'none'])

// Returns null if valid, or an error string.
export function validateCustomProvider(data: unknown): string | null {
  if (!data || typeof data !== 'object') return 'invalid payload'
  const d = data as Record<string, unknown>

  const id = typeof d.id === 'string' ? d.id.trim() : ''
  if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) {
    return 'id is required and must be alphanumeric/dash/underscore'
  }

  const label = typeof d.label === 'string' ? d.label.trim() : ''
  if (!label) return 'label is required'

  const baseUrl = typeof d.baseUrl === 'string' ? d.baseUrl.trim() : ''
  if (!baseUrl) return 'baseUrl is required'
  if (baseUrl.length > 512) return 'baseUrl too long (max 512)'

  // Shell-injection guard: the baseUrl is POSIX single-quote-escaped by the
  // helper (sq() in main-agent-custom-provider.mjs) before being interpolated
  // into the tmux launch command. Reject characters that are structurally
  // invalid in URLs anyway; single-quotes are handled by sq() but excluded here
  // to keep the validation conservative.
  if (NOT_IN_ADDRESS.test(baseUrl)) {
    return 'baseUrl contains disallowed characters (no quotes, shell metacharacters, or whitespace)'
  }

  // Parse with URL constructor to catch malformed inputs and verify the
  // hostname explicitly -- startsWith checks are vulnerable to prefix tricks
  // like http://localhost.evil.com or https://(empty host).
  let parsed: URL
  try { parsed = new URL(baseUrl) } catch {
    return 'baseUrl is not a valid URL'
  }
  const protocol = parsed.protocol
  const hostname = parsed.hostname
  if (protocol !== 'https:' && protocol !== 'http:') {
    return 'baseUrl must use https:// or http://'
  }
  if (holdsMoreThanAddress(baseUrl, parsed)) {
    return 'baseUrl must be the address alone: no user name, password, "?" or "#". Put the key in the Vault.'
  }
  // An IPv6 host comes back in brackets.
  if (protocol === 'http:' && !isLoopbackHost(hostname.replace(/^\[|\]$/g, ''))) {
    return 'http:// is only allowed for localhost or 127.x.x.x'
  }
  if (!hostname) {
    return 'baseUrl must have a non-empty hostname'
  }

  const authHeader = d.authHeader as string
  if (!VALID_AUTH_HEADERS.has(authHeader as AuthHeaderType)) {
    return 'authHeader must be x-api-key, Bearer, or none'
  }

  const vaultKey = d.vaultKey === null || d.vaultKey === undefined ? null : String(d.vaultKey).trim()
  if (authHeader !== 'none' && !vaultKey) {
    return 'vaultKey is required unless authHeader is none'
  }

  return null
}
