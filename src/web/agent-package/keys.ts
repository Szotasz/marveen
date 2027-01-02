// Released agent package signing keys (MIOAGENTINSTALL1114, plan 9.1; contract Sz-4.6).
//
// Public keys only, in the contract's JWK shape:
//   {"kty":"OKP","crv":"Ed25519","x":"<base64url>","kid":"<kid>"}
// The list may hold the current AND the next kid during a key rotation; a
// package signed with either is valid. A test key never belongs here; a
// pinning test checks the kid and x pairs against a fixed set.
//
// The first released key, the publisher's public key as handed over
// (2026-12-02). This build must be out before the publisher signs with it:
// an install without the kid refuses a package signed with it (unknown_kid).

import type { Jwk } from './verify.js'

export const RELEASED_KEYS: readonly Jwk[] = Object.freeze([
  Object.freeze({ kty: 'OKP', crv: 'Ed25519', x: 'BTh0sxcoZd1D4qjIdiFVcuYrr0EEW2T8S1A2SMkN_n8', kid: 'mio-agent-pkg-2026-12-07172490' }),
])
