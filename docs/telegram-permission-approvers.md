# Telegram permission approvers

The Telegram plugin patcher supports an optional `permissionApprovers` list in
the operator-managed `access.json`:

```json
{
  "allowFrom": ["101", "202"],
  "permissionApprovers": ["101"]
}
```

Both paired users can chat. Only `101` receives permission prompts and may answer
their Allow, Deny or See more buttons, or the `yes abcde` / `no abcde` text form.
Configured approvers must also occur in `allowFrom`. Duplicates are removed.
A nonempty list with no paired approvers authorizes nobody. Invalid entries or
an explicit non-array value grant no additional rights. While the configured
list remains nonempty, removing an approver also disables their answers to
previously displayed prompts after the access state is reloaded. With
`TELEGRAM_ACCESS_MODE=static`, access is snapshotted at boot, so changes including
revocations take effect only after a restart.

Omitting the field or setting it to `[]` preserves the paired `allowFrom` policy
for prompt recipients and callback buttons.

Text approvals are stricter regardless of this setting. Previously, a member
of an allowlisted group who was outside `allowFrom` could approve with
`yes <id>` or deny with `no <id>`. After this patch those messages are ordinary
chat and do not emit a permission event, even with a missing or empty list.

The operator edits this file and restarts the session through the normal channel
startup path. The patcher then applies `permapprovers` to the cached plugin.
Agents should not edit the access list or grant themselves approval rights.

All six source anchors must match exactly once. If the plugin changes shape,
the patch is left unapplied, a `LOUD` warning describes the fallback, and the
patch state records `anchor-missing`. As with the other independent plugin
patches, startup continues with the plugin's original permission policy;
check the patch result before relying on this setting. The system-status row
checks the actual `permapprovers` marker and warns when it is missing, including
the fallback to every paired user receiving and answering permission prompts.
An existing marked patch is left unchanged on repeated runs.

The behavioral tests use a synthetic plugin model. They do not reproduce the
complete real-plugin group gate or guarantee compatibility with every plugin
version. The upstream reviews separately measured real 0.0.6 and 0.0.7 copies.
