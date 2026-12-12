# Pairing a desktop machine (DESKTOPPAIR1207)

A paired desktop machine is a Windows PC running the Marveen Desktop app. The app connects **out** to this
server over SSH and publishes its MCP endpoint on the server's loopback with a reverse forward (`-R`). No inbound
port opens on the machine. Once paired, the machine is an ordinary desktop of the Vault page's Desktops list
(DESKTOPLEASE1206): agents lease it and call its tools through `/api/desktops/:id/...`, and nothing else in the
desktop lease, proxy or MCP code changes.

This feature depends on the desktops/leases work (#3357).

## Flow

1. The app generates an ed25519 key and shows its line: `ssh-ed25519 AAAA... marveen-remote:<installId>`.
2. The owner opens **Vault, Desktops, Pair a machine**, pastes the line and a name, and submits. The route is
   `POST /api/desktops/pair` (owner session only; the shared token and device keys are refused):

   ```json
   { "name": "Office PC", "key_line": "ssh-ed25519 AAAA... marveen-remote:<uuid>", "host": "optional", "ssh_port": 22 }
   ```

3. The server, in one step:
   - allocates a listen port `P` for the machine (see below);
   - writes one line to `authorized_keys` (shape below);
   - mints a `desktop`-scope device key for the machine;
   - creates the desktop with endpoint `http://127.0.0.1:<P>/mcp`, no bearer (see "Signed requests"), and an
     **empty** allowlist: the owner picks the sub-agents on the Desktops page;
   - answers `201` with a one-time **pairing code** (bundle), shown once as text and QR.
   Any failure rolls all of it back.
4. The owner pastes the pairing code into the app. The app connects and asks the server to listen on
   `127.0.0.1:<P>`.

Pairing the same key again (same `installId`, with the owner's confirmation) keeps the machine's desktop id and
port and replaces the device key. A key whose `installId` already belongs to a Bridge (remote) device is refused
(`install_id_in_use`), and the other way round.

## The authorized_keys line

```
restrict,port-forwarding,permitopen="127.0.0.1:<web>",permitlisten="127.0.0.1:<P>",command="/bin/false" ssh-ed25519 AAAA... marveen-remote:<installId>
```

- `permitlisten` limits TCP `-R` to exactly `127.0.0.1:<P>`. The client must request that address literally:
  `-R <P>` without an address, or `localhost:<P>`, is refused by sshd.
- `permitopen` limits `-L` to the dashboard's web port, which the app needs only for self-unpair.
- `command="/bin/false"` and `restrict` leave no shell, PTY, agent or X11 forwarding.
- The machine is identified by its **key**, not by its source address.
- The Bridge service-port editor never rewrites a desktop line (it would drop `permitlisten`).

### What the line cannot do: sshd settings you need

These were measured on OpenSSH 8.2, 8.9, 9.2, 9.6 and 10.0 (TROY F0, 2026-12-07):

- **A unix-socket remote forward is not stopped by `permitlisten`.** Set `AllowStreamLocalForwarding no` in
  `sshd_config` (or in a `Match` block for the Marveen user). The pairing panel repeats this.
- `AllowTcpForwarding` must allow remote forwards (`yes` or `remote`).
- `GatewayPorts` should stay `no`, so a listener can only ever bind to loopback.

**Finding on the existing Bridge line (TROY-20261207-01):** the Bridge line has `permitopen` but no
`permitlisten`, so a Bridge key may open any TCP `-R` on the server. This change does not alter the Bridge line;
it is reported separately.

## Listen ports

`P` is taken from `18100`-`18199`, one per machine, skipping ports in use by any process and ports already
assigned to another pairing. A re-pair keeps its port. When the range is full the pairing is refused.

## The pairing code (bundle)

Base64 of a JSON object, format `marveen-remote/1`, kind `desktop`:

| field | meaning |
|---|---|
| `displayName` | the name the owner gave |
| `host`, `sshPort`, `sshUser` | where the app connects |
| `hostKey` | the server's SSH host key; the app pins it and refuses any other |
| `remotePort` | the dashboard web port (for `-L`, self-unpair only) |
| `installId`, `desktopId` | the machine's identities |
| `listenPort` | `P` |
| `serverSignKey` | this server's request-signing public key (raw ed25519, base64); the app takes only requests it signed |
| `dashboardToken` | the machine's `desktop`-scope device key |

The code is a secret. It is shown only in the pair response and is not stored or shown again; the page clears
it when the panel closes.

## Signed requests

The listen port is a plain loopback port: when the tunnel is down, any local process can bind it. So a paired
machine has no static secret a listener could catch and replay, and the server tells nothing to a listener before it
has proved it is the machine. Every HTTP request of a forward:

1. **Challenge.** The server sends `POST /mcp/challenge` with `{"challenge": <32 random bytes, base64url>}`. The app
   answers `{"nonce", "sig"}`: a one-use nonce (good for 10 s) and its device-key signature over
   `marveen-desktop-chal-v1\n<installId>\n<challenge>\n<nonce>`. The server checks it against the key of the
   machine's `authorized_keys` line. If that fails, nothing else is sent (`502 upstream_unverified`), so a listener
   never sees a request body.
2. **Request.** The request goes out with `X-Marveen-Nonce`, `X-Marveen-Agent` (the lease holder) and
   `X-Marveen-Sig`. That header is the signature of **this machine's own server key** over
   `marveen-desktop-req-v1\n<installId>\n<nonce>\n<METHOD>\n<path>\n<agent>\n<sha256(body) hex>`. The app takes
   it only with a nonce it issued (spent on first use), its own install id, and no query string.
3. **Answer.** The answer carries `X-Marveen-Resp-Sig`, the device-key signature over
   `marveen-desktop-resp-v1\n<nonce>\n<status>\n<sha256(body) hex>`. An answer without it is never handed on
   (`502 upstream_unverified`). Answers are read only up to the size limit (`too_large`).

The keys:

- **Server key.** Each pairing makes a fresh ed25519 key for that machine only. The vault keeps it at
  `desktop-endpoint-<id>.signkey`, a name no generic vault path lists, serves, binds, writes or deletes. The public
  half travels in that machine's pairing code only. A re-pair makes a new key. Deleting or unpairing the desktop
  removes the key. A forward never makes a key: without one it is `409 no_signing_key`.
- **Device key.** The device key is the key of the machine's `authorized_keys` line. Exactly one live line must
  exist for its install id: not commented out, not two lines. That line must hold the key the machine was paired
  with (the pairing row keeps its sha256). Otherwise the call is `409 no_device_key`.
- **Leaked or lost key.** If a server key leaks or is lost, re-pair that machine. The other machines are not
  affected.

Both repos check the same test vector, negative cases included (`src/__tests__/fixtures/desktop-sign-vector.json`).

What this does not do:

- It does not stop an agent of the same fleet. The allowlist and the lease are meant for honest agents, not hostile
  ones; see "Trust model" in the desktop app README.
- It does not stop a flood. Whoever reaches the app's port can ask for challenges. The app drops its oldest nonce
  when 64 are live and logs it, so a flood cannot lock the server out with a few requests. A flood that keeps
  outrunning the server can still make the machine unreachable.
- It does not prove liveness. The "online" status still means "something listens on the port", not "the machine
  answered".

## The desktop-scope device key

A `desktop` key can call exactly one route: `POST /api/desktops/self/unpair`. Every other path and method is a
`403` before any route runs. The generic device-key mint route cannot create one.

## Status and orphans

Every 60 seconds the server probes each pairing's `127.0.0.1:<P>`; an answer updates `last_seen_at`. The
owner's `GET /api/desktops` adds to a paired desktop:

```json
"pairing": { "listenPort": 18100, "createdAt": 1796000000, "lastSeenAt": 1796000500, "status": "online" }
```

- `online`: the port answers now.
- `offline`: it does not.
- `orphaned`: not seen for 7 days, or never seen within 24 hours of pairing. The card says so and suggests
  withdrawing it. Nothing is removed automatically.

## Withdrawing a pairing

Each of these removes, in one step, the `authorized_keys` line, the device key, the desktop with its vault
entries, the pairing row, and ends the live SSH session. They also resync the agents' MCP
config and answer with `restartAgents`.

- `DELETE /api/desktops/:id/pairing` (the card's **Withdraw pairing** button).
- `DELETE /api/desktops/:id` on a paired desktop.
- Revoking the machine's device key in Settings.
- `POST /api/desktops/self/unpair` with the machine's own key (the app's uninstaller does this). The answer
  is sent first, then the session is ended.

sshd checks `authorized_keys` only at login, so removing the line does not end a session that is already up.
The server tries: on Linux it finds the socket listening on `127.0.0.1:<P>` in `/proc/net/tcp` and looks for the
`sshd` process holding it, then sends it `SIGTERM`. **With a stock OpenSSH this does not succeed**: sshd marks its
session processes non-dumpable, so their `/proc/<pid>/fd` belongs to root and the listener cannot be traced to a
process (measured 2026-12-07 on OpenSSH 9.6p1 Ubuntu and 10.0p2 Alpine). The answer then says
`"sessionsEnded": null` and the owner notification says the session lasts until it drops. `0` means nothing was
listening.

What a session left over after a withdrawal can still do (measured on 10.0p2):

- It keeps its listener on `127.0.0.1:<P>` until the connection drops. The desktop and its vault entries are gone,
  so no agent calls it, and a new pairing skips the port while it is in use.
- Its `-L` to the dashboard web port stays allowed, but the machine's device key is revoked and the dashboard does
  not trust loopback, so that path reaches only what an unauthenticated client reaches.
- Once it drops it cannot come back: the reconnect is refused (`Permission denied (publickey)`).

**In short: after a withdrawal an existing connection lives until it drops by itself, and it cannot be built
again.** Ending it at once is an administrator's step on the server:

```sh
sudo ss -tlnp 'sport = :<P>'      # the users:(("sshd",pid=<PID>,...)) column names the session process
sudo kill <PID>                   # only that PID: other sessions of the same user are left alone
```

Check that the process is `sshd` and that it holds `127.0.0.1:<P>` before ending it.

Every pairing and withdrawal writes a config-change row, an audit row and an owner notification.
