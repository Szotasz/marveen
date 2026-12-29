# Dashboard calls: helper recipes

Read on demand. EVERY dashboard call uses HELPER, overriding older token curl recipes,
including inter-agent messages to any recipient (your lead, the main agent, task-done
notices and unknown-sender pings). The helper reads the token itself: never put a token
or payload text on the command line. Write text with the Write tool into your own file.
The shell never sees its contents; backticks and command substitutions in text stay text.

Replace the uppercase placeholders with the values in your generated **Dashboard calls**
section: HELPER is the complete `bash .../scripts/marveen-api.sh` prefix; AGENT is your
identity, MAIN_AGENT the main agent's identity; MEMORY_FILE, LOG_FILE and MESSAGE_FILE
are your absolute, shell-quoted payload paths. Preserve their quoting. These are textual
placeholders, not environment variables; do not execute them literally. Replace `<ID>`,
`<id>` and `KULCSSZO` with the record id and search word. Each line is a separate call.

```bash
HELPER memory-save AGENT warm "kulcsszo1, kulcsszo2" MEMORY_FILE
HELPER memory-search AGENT KULCSSZO --category warm
HELPER memory-list AGENT hot
HELPER memory-get <ID>
HELPER memory-move <ID> cold AGENT
HELPER daily-log AGENT LOG_FILE
HELPER message AGENT MAIN_AGENT MESSAGE_FILE
HELPER schedules-list
HELPER messages-list AGENT --status pending
```

- In `message`, the second name is the recipient: replace MAIN_AGENT with whoever the
  message is for, including your lead or the main agent and task-done notices.
- Read the FIRST search output line, the `X-Memory-Search` header: `relaxed=true` is a
  salvaged approximation, not evidence; `MISSING` means the search never started.
  Add `--strict` for an absence claim. The helper encodes accented search words itself.
- One file, one send: write it, send it, then prepare the next one; never prepare two in
  parallel in the same file. The helper empties recipe files after a successful send and
  rejects empty files, so an old text is never sent again.
- Tiers: hot, warm, cold, shared. A move changes only the tier; do not resend the content.
- `schedules-list` is read-only. Only the main agent creates or changes schedules.
- There is no delete verb: deletion is the owner's decision (data_delete).
- Exit codes: 0 success; 1 server error; 2 bad call or no token, nothing sent;
  3 dashboard unreachable or no response. For a write, read back before retrying.
- List all verbs with `HELPER --help`.

## Vault web login

`HELPER vault-logins AGENT` lists entries and allowed agents. If AGENT equals MAIN_AGENT,
delegate a task that needs a web login to an allowed sub-agent: the server does not allow
the main agent to log in (an entry may allow only sub-agents).

For a sub-agent, `HELPER vault-login AGENT <id>` logs in in YOUR OWN browser (your
marveen-browser tool). You never receive the password, only the outcome (success, 2fa,
wrong, ...). For 2fa ask the owner to enter the code in the browser window. After wrong,
or unknown after the password was submitted, the entry is locked until the owner unlocks it.
