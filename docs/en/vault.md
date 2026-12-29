# Vault & encryption

> API keys do not sit in plaintext files. An encrypted vault, backed by the OS keychain.

---

## 🎯 What it does / why it matters

The API keys, tokens and passwords of the MCP servers are held by an **encrypted vault** (AES-256-GCM). Out of the box, Claude Code stores these in **plaintext** in `.mcp.json`, which is a security risk: any process can read them, a prompt injection can pull them out, and they can end up in git by accident.

The vault solves this: `.mcp.json` holds only `vault:SECRET_ID` references, the real values are encrypted, and they are resolved only at start-up, in memory. The agents never print a secret's value (to a log or a message); they use it as a reference.

**A curiosity:** on read, the system injects the secret into the running process without the value ever showing up in the transcript or in a file. A key can be used without the assistant "even seeing it".

---

## 🛠 How it works

### Master key storage

- **macOS**: the master key is in the Keychain (`com.<slug>.vault` service): the OS's encrypted key store, part of disk encryption, tied to the login, transparent. An earlier file-based key (`store/.vault-key`) is migrated into the Keychain automatically on first start.
- **Linux**: no Keychain, so the master key is file-based (`store/.vault-key`, `chmod 600`). The encryption is AES-256-GCM here too; the key's protection rests on the OS file permissions and disk encryption (LUKS is recommended in production).

### Scan and import

On the dashboard's Vault page, **Scan and import** finds the plaintext secrets in the `.mcp.json` files and offers to import them. After that, `.mcp.json` holds a `vault:SECRET_ID` reference instead of the plaintext, and the MCP command is wrapped with `vault-env-wrapper.sh`, which resolves the references at start-up.

The scanner catches the sensitive keys of the `env` section of `.mcp.json` (`_KEY`, `_TOKEN`, `_SECRET`, `_PASSWORD`, `API_*`, `AUTH_*`, `OAUTH_*` and so on). It does not detect secrets passed in `args` (for example `--api-key`); those have to be moved to env by hand.

### Layout

```
store/vault.json               # encrypted secrets (AES-256-GCM)
store/vault-bindings.json      # secret <-> MCP server binding
scripts/vault-env-wrapper.sh   # runtime resolving wrapper
scripts/vault-resolve.mjs      # secret ID -> plaintext resolution
```

### Use by agents

Agents can read a secret programmatically (for example to set up a press CLI's auth) through the dist vault module, without printing the value. Secrets are identified by label. Like the dashboard's `/api/autonomy`, it is a Bearer-token protected API.

---

### Secret routes

- `GET/POST /api/vault`: list secrets / create or replace one (`id`, `label`, `value`; re-syncs bound MCP configs). 403 for an `ssh-key-*` or `web-login-*` id, new or stored; the same on `POST /api/vault/import`.
- `GET /api/vault/:id`: read a value (audited).
- `PATCH /api/vault/:id` with `{ "label": "..." }`: change only the description. The value is never decrypted or re-sent and nothing is synced. An empty label falls back to the id; at most 200 characters; 404 for an unknown id; 403 for `ssh-key-*` entries.
- `DELETE /api/vault/:id`: delete a secret and its bindings.

---

## 🔑 SSH Vault (servers and keys)

> A central register of SSH servers and keys for the fleet, separate from the generic encrypted secrets.

Next to the generic secret vault, the dashboard has a dedicated **SSH Vault** module that keeps the SSH servers the fleet reaches and the keys that belong to them.

### Data model

- `vault_ssh_servers`: the registered servers (host, user, an optional `ssh_key_id` reference).
- `vault_ssh_keys`: the shared SSH key set (label, username, public key, fingerprint, key type). One key can be bound to **several servers** (a many-servers-to-one-key model).
- The private keys live in the generic `vault.ts` encrypted store (as entries prefixed `ssh-key-<id>`), but they are filtered out of the generic `/api/vault` listing: they are reachable only on the SSH key store's own endpoint (`/api/vault/ssh-keys`), so they are not duplicated on the UI.

### API endpoints

- `GET/POST /api/vault/ssh-servers`, `PUT/DELETE /api/vault/ssh-servers/:id`: server CRUD.
- `GET/POST /api/vault/ssh-keys`: list the key set / generate a new ed25519 pair.
- `POST /api/vault/ssh-keys/import`: import an existing private key (the public key and fingerprint are derived automatically, `ssh-keygen -y`).
- A label names one key: on generate and import, a label that already exists (case-insensitive) gets `409` with `code: "label_taken"`. `POST /api/vault/ssh-servers/:id/generate-key`, which generates for a server, picks the label itself, with a number on a taken label (`… 2`, `… 3`).
- `GET /api/vault/ssh-keys/:id/public-key`: the public key plus the install (`authorized_keys`) instructions.
- `DELETE /api/vault/ssh-keys/:id`: delete a key; the bound servers' reference is removed too, and the underlying encrypted secret is cleaned up (`deleteSecret`), so no orphan entry is left.

### UI

On the dashboard's Vault page, a separate section (SSH key store) shows the key set (list/copy/delete), and in the SSH Servers section (card and table view) the key bound to a server can be switched in a dropdown. When a new server is added, a separate, key-picker-only info modal shows the install commands, without a server picker, since the new server is not registered yet.
