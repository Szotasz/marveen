# Mail delta precheck

This opt-in helper reuses the existing Graph client credentials. It does not configure a mailbox or change a schedule. Run it as the authorized mailbox owner, with an absolute state directory owned by that user and mode0700. State files are mode0600; symlinks, unsafe ancestors and another holder's lock are refused.

```sh
/absolute/checkout/node_modules/.bin/tsx /absolute/checkout/scripts/graph-mail-delta.ts check --state-dir /absolute/private/mail-delta
/absolute/checkout/node_modules/.bin/tsx /absolute/checkout/scripts/graph-mail-delta.ts pending --state-dir /absolute/private/mail-delta
```

Only exit0 with exact `SKIP` means that the ordinary task may be skipped. All errors fall back to the ordinary full mailbox check. Initial bootstrap, cursor expiry and unknown read-state events require that full check. A returned batch remains pending across repeated prechecks and failed/busy deliveries.

Use this precheck only for tasks whose sole purpose is detecting new mail.
`SKIP` means no new mail since the last acknowledged batch in this folder.
Tasks that also do time-based work on old mail, such as reminders or follow-ups,
must not use it to skip their work.

After the ordinary full mailbox check has completed successfully, acknowledge its exact batch:

```sh
/absolute/checkout/node_modules/.bin/tsx /absolute/checkout/scripts/graph-mail-delta.ts ack --state-dir /absolute/private/mail-delta --batch <returned-uuid>
```

Fetching, delivering a task and displaying pending metadata never acknowledge it. Do not put `ack` in the precheck wrapper or an unconditional cleanup handler. Use the same `--folder` and state directory for check/pending/ack. A separate Bash wrapper may `exec` the first command for an operator-selected scheduler `preCheck`; this change does not install one.

The helper intentionally remembers at most 10,000 distinct message IDs. An
Inbox containing more than 10,000 IDs cannot bootstrap. An initialized folder
can also reach the limit as IDs accumulate; IDs leave only through removal
events or a successful cursor-expiry resync. Do not rely on removal events
being present in a `changeType=created` feed. Exceeding the limit refuses the
round, preserves the existing state and requests the ordinary full mailbox
check instead of `SKIP`. The helper does not evict old IDs or reset itself.

Delta rounds have a five-second CLI budget, including a transport that ignores
its abort signal. This is not a five-second end-to-end process limit: startup
and the existing Graph client's credential/token work have their own timing.
Large folders, malformed responses, unsafe cursors and state failures request
the ordinary check.

While holding locks, the process handles `SIGTERM` and `SIGINT` by closing its
owned lock descriptors and removing only paths whose device and inode still
match the acquired lock, then exits with code 143 or 130. Replaced locks are
preserved. These handlers are removed after the last operation completes.
`SIGKILL`, a crash, or failure to remove a lock can still leave it behind:
recovery is an explicit operator action after verifying no process owns the
state. No stale lock is automatically stolen. Same-user hostile filesystem
mutation is outside this boundary.

On macOS, do not place `--state-dir` under `/tmp` or `/var`: these paths contain
system symlinks which the ancestor checks reject. Use a private canonical
directory instead. Test fixtures use `realpathSync(tmpdir())`; production
symlink rejection is unchanged.
