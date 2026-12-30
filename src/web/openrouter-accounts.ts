// Which OpenRouter key an agent runs on (kanban 22b87620). The accounts are not a new registry: the fleet key is
// built in, and every custom provider pointing at openrouter.ai already names another account (label + vault key).
//
// The account id IS the vault key id. Only an id returned here is ever stored or launched with, and only one whose
// name starts with "openrouter-": a config file must not be able to send some other vault secret to OpenRouter.

import { listCustomProviders, type CustomProviderDef } from './custom-providers.js'
import { getSecret } from './vault.js'

export const DEFAULT_OPENROUTER_ACCOUNT = 'openrouter-fleet-key'
const DEFAULT_LABEL = 'OpenRouter (flotta-kulcs)'

export interface OpenRouterAccount { id: string; label: string }

function isOpenRouterHost(baseUrl: string): boolean {
  try { return new URL(baseUrl).hostname === 'openrouter.ai' } catch { return false }
}

export function openRouterAccountsFrom(providers: readonly CustomProviderDef[]): OpenRouterAccount[] {
  const labels = new Map<string, string>([[DEFAULT_OPENROUTER_ACCOUNT, DEFAULT_LABEL]])
  for (const p of providers) {
    if (p.vaultKey && p.vaultKey.startsWith('openrouter-') && isOpenRouterHost(p.baseUrl)) labels.set(p.vaultKey, p.label)
  }
  return [...labels].map(([id, label]) => ({ id, label }))
}

/** The accounts an agent can actually be put on: those whose key is in the vault. */
export function listOpenRouterAccounts(): OpenRouterAccount[] {
  return openRouterAccountsFrom(listCustomProviders()).filter((a) => getSecret(a.id) !== null)
}
