// What a saved base URL may hold: the address alone. Shared by the custom providers and the federation peers.
// No imports: the launch helper of the main agent loads it too (through custom-providers.ts).

// Characters an address never needs; saving refuses them.
// eslint-disable-next-line no-useless-escape
export const NOT_IN_ADDRESS = /["$`\\;|&(){}<>'\s]/

// "?" and "#" count in the raw text: an empty one is gone from the parsed URL.
export function holdsMoreThanAddress(raw: string, url: URL): boolean {
  return url.username !== '' || url.password !== '' || /[?#]/.test(raw)
}

/** The address a request to this URL goes to, without the user name, the password, the query and the fragment. */
export function addressAlone(url: URL): string {
  return `${url.protocol}//${url.host}${url.pathname === '/' ? '' : url.pathname}`
}
