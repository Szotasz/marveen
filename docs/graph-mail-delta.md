# Mail delta precheck

This opt-in helper reuses the existing Graph client credentials. It does not configure a mailbox or change a schedule. Run it as the authorized mailbox owner, with an absolute state directory owned by that user and mode0700. State files are mode0600; symlinks, unsafe ancestors and another holder's lock are refused.

```sh
/absolute/checkout/node_modules/.bin/tsx /absolute/checkout/scripts/graph-mail-delta.ts check --state-dir /absolute/private/mail-delta
/absolute/checkout/node_modules/.bin/tsx /absolute/checkout/scripts/graph-mail-delta.ts pending --state-dir /absolute/private/mail-delta
```

Only exit0 with exact `SKIP` means that the ordinary task may be skipped. All errors fall back to the ordinary full mailbox check. Initial bootstrap, cursor expiry and unknown read-state events require that full check. A returned batch remains pending across repeated prechecks and failed/busy deliveries.

After the ordinary full mailbox check has completed successfully, acknowledge its exact batch:

```sh
/absolute/checkout/node_modules/.bin/tsx /absolute/checkout/scripts/graph-mail-delta.ts ack --state-dir /absolute/private/mail-delta --batch <returned-uuid>
```

Fetching, delivering a task and displaying pending metadata never acknowledge it. Do not put `ack` in the precheck wrapper or an unconditional cleanup handler. Use the same `--folder` and state directory for check/pending/ack. A separate Bash wrapper may `exec` the first command for an operator-selected scheduler `preCheck`; this change does not install one.

Bounded rounds use one five-second CLI deadline. Large folders, malformed responses, unsafe cursors and state failures request the ordinary check. A crash can leave an exclusive lock: recovery is an explicit operator action after verifying no process owns the state. Same-user hostile filesystem mutation is outside this boundary.
