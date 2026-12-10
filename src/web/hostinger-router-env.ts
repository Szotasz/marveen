// HOSTINGERROUTERENV1208: the Hostinger AI Router key from the container's environment, taken into the vault once, at
// the container's start (docker/first-boot.sh runs hostinger-router-env-cli.js). After that the vault is the only
// source: nothing else reads the variable, and the launch path is unchanged. The router itself is not switched on here:
// it stays the owner's choice (the wizard or the main agent's card), never the default.
//
// The value never leaves this module as text: the answer is one of the outcomes below, and its line names no value.
// docker/entrypoint.sh hands the variable to first-boot.sh only, and the CLI drops it from its own environment before it
// does anything else, so no later process of the container (supervisor, the dashboard, an agent) inherits it.
import { getSecret, setSecret } from './vault.js'
import { checkRouterKey, routerAvailable, HOSTINGER_ROUTER_VAULT_KEY, HOSTINGER_ROUTER_VAULT_LABEL } from './hostinger-router.js'

/** The variable's name: in docker/hostinger-compose.yml and docs/docker.md (Marveen approved it, 92067). */
export const ROUTER_KEY_ENV = 'MARVEEN_HOSTINGER_ROUTER_KEY'

export type RouterKeyImport =
  | 'absent' | 'not-hostinger' | 'invalid' | 'already-stored' | 'other-key-stored' | 'vault-unreadable' | 'write-failed' | 'stored'

export interface RouterKeyImportDeps {
  available: (projectRoot: string) => boolean
  get: (id: string) => string | null
  set: (id: string, label: string, value: string) => void
}

const defaultDeps: RouterKeyImportDeps = { available: routerAvailable, get: getSecret, set: setSecret }

/** The key into the vault when it passes the router's own check (checkRouterKey, as applyMainRouter's callers) and the
 *  vault holds no router key yet. A key already there is never overwritten: a different one is left, and said so. */
export function importRouterKeyFromEnv(raw: string | undefined, projectRoot: string, deps: RouterKeyImportDeps = defaultDeps): RouterKeyImport {
  if (raw === undefined || raw.trim() === '') return 'absent'
  if (!deps.available(projectRoot)) return 'not-hostinger'
  if (checkRouterKey(raw) !== null) return 'invalid'
  const key = raw.trim()
  let existing: string | null
  try { existing = deps.get(HOSTINGER_ROUTER_VAULT_KEY) } catch { return 'vault-unreadable' }
  if (existing && existing.trim()) return existing.trim() === key ? 'already-stored' : 'other-key-stored'
  try { deps.set(HOSTINGER_ROUTER_VAULT_KEY, HOSTINGER_ROUTER_VAULT_LABEL, key) } catch { return 'write-failed' }
  return 'stored'
}

/** One line for the container's log. None of them carries the value. */
export const ROUTER_KEY_IMPORT_LINES: Record<RouterKeyImport, string> = {
  'absent': `${ROUTER_KEY_ENV} is not set; nothing to take.`,
  'not-hostinger': `${ROUTER_KEY_ENV} is set, but this is not a Hostinger install (store/.platform); the key was not taken.`,
  'invalid': `${ROUTER_KEY_ENV} does not look like a Hostinger AI Router key (sk-hstgr-, 20 to 512 characters, no spaces); the key was not taken.`,
  'already-stored': `${ROUTER_KEY_ENV}: the same key is already in the vault; nothing changed. The variable can be removed from the compose settings.`,
  'other-key-stored': `${ROUTER_KEY_ENV}: the vault already holds a different Hostinger AI Router key; it was NOT overwritten. Change the key on the main agent's card in the dashboard.`,
  'vault-unreadable': `${ROUTER_KEY_ENV}: the vault could not be read; the key was not taken (nothing is overwritten blind).`,
  'write-failed': `${ROUTER_KEY_ENV}: the key could not be written into the vault; it was not taken.`,
  'stored': `${ROUTER_KEY_ENV}: the Hostinger AI Router key is in the vault now. Choose the router in the setup wizard or on the main agent's card; the variable can be removed from the compose settings.`,
}

/** The CLI's whole work: the value out of the given environment first, then the import. Returns the outcome. */
export function runRouterKeyImport(env: NodeJS.ProcessEnv, projectRoot: string, deps: RouterKeyImportDeps = defaultDeps): RouterKeyImport {
  const raw = env[ROUTER_KEY_ENV]
  delete env[ROUTER_KEY_ENV]
  return importRouterKeyFromEnv(raw, projectRoot, deps)
}
