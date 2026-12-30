# Named-script send exceptions

## What opens

An owner can grant a sub-agent a fixed Bash invocation of an external script
in `draft` and/or `send` mode. The exact absolute script path, its content
hash, modes and flags come from install-local operator config in
`store/agent-send-exceptions.json`. The framework ships no grants. No
environment variable redirects this file.

The gate resolves bare interpreter names (`node`, `nodejs`, or the `node` in
`/usr/bin/env node`) using the hook's own PATH. The Bash tool runs the command
after loading the session's shell snapshot (aliases, functions and PATH) from
the agent's startup files. The gate cannot see that snapshot, so those startup
files must stay owner-controlled.

## Config

```json
{
  "agents": {
    "<agent-name>": {
      "scripts": [
        { "path": "/absolute/path/to/runner.ext", "sha256": "<64 lowercase hex>" }
      ],
      "modes": ["draft", "send"],
      "valueArgs": ["--to", "--cc", "--subject", "--body-file"],
      "repeatableArgs": ["--attach"],
      "booleanArgs": ["--confirm-send"],
      "readFiles": ["/absolute/path/to/extra.json"]
    }
  }
}
```

The original five entry keys are required. The optional `readFiles` key is an
array (possibly empty) of unique, nonempty absolute path strings. An absent
`readFiles` means an empty list. It permits additional read paths in the
invocation; these paths need not be included in every invocation. `scripts` is an array of `{ "path", "sha256" }`
objects: at least one entry, no duplicate paths, an absolute `path` and a
`sha256` of exactly 64 lowercase hex characters. The other four keys are
arrays of distinct nonempty strings; modes are `draft` and `send`. Flag names
must be distinct across the three flag lists. Unknown entry keys invalidate
only that entry. `--envelope-sha256`, `--bcc`, `--reply-to`, `--from`,
`--sender` and `--return-path` are gate-reserved: listing any of them in
`valueArgs`, `repeatableArgs` or `booleanArgs` invalidates the entry.
Missing, unreadable or invalid JSON grants no exceptions.

The grant binds the script content and path. On every invocation both gates
read the entry script ONCE, compare the sha256 of those bytes to the granted
value, and run a conservative loader scan on the SAME bytes as an early refusal only.
The scanner does not grant the exception; Node runtime restrictions are required. Unreadable files,
hash mismatches and refused source all mean no exception. The scan requires
strict UTF-8, refuses identifier Unicode escapes, dangerous loader/runtime
names and options, and accepts only literal `node:` built-in specifiers in
`require`, `import` and `from` forms. Comments and strings count too, so even
harmless mentions can refuse a script. A script that needs a child process,
a worker, vm, eval or a non-builtin module cannot use the exception.

The script file and EVERY ancestor directory, up to and including `/`, must
also be unwritable by the gate's own uid. The configured path must be its own
real path: a path with a symlink anywhere in it is refused even when every
directory is unwritable (configure the output of `realpath <file>` instead), and
a path that cannot be resolved fails closed. Unknown permission states fail closed.
A read-only file system counts as unwritable (EROFS, like EACCES and EPERM); any other error from the
permission probe fails closed, and both gates apply the same rule. A gate running as root (effective uid 0)
never grants the exception.
Sticky writable directories such as `/tmp` count as writable. A failed content or path check falls back to the
ordinary gate decisions.

The whole command must be one literal invocation with this exact shape:

```text
<interp> --permission --allow-fs-read=<P1> ... --allow-fs-read=<Pn> <script> <mode> <args...>
```

`--permission` must immediately follow the interpreter. At least one read flag
is required, and only `--allow-fs-read=<absolute-path>` flags may occur before
the script. Use **one flag per path**: a comma-joined list grants nothing on
current Node (measured on v22.22.2), and the gate refuses it. The read values
must be unique and include the script, the `--body-file` value if present,
and every `--attach` value. Only paths in that required set or the grant's
optional `readFiles` list may appear. Any subset of `readFiles` may be included.
The allow flags may appear in any order. Other runtime flags, two-token read
flags, relative read paths and the old command shape receive no exception.
Each read path must be a regular file or must not exist yet, and must be
written in canonical form: no `.`, `..` or empty segment and no trailing
slash. A directory, a symlink (to a file or a directory), a non-canonical
spelling or a path the gate cannot inspect receives no exception: Node
treats a granted directory, also one reached through a symlink, as a grant
for its whole tree, and it resolves a grant path lexically, so a missing
parent followed by `..` becomes a grant for the directory above it (both
measured on v22.22.2). The check runs
when the gate decides; a swap by a concurrent process afterwards is out of
scope.

Whole quoted arguments are accepted; expansions, escapes, quote concatenation,
shell metacharacters, assignments, compound commands, pipes and redirections
are not. Value flags take one value and cannot repeat; only repeatable value
flags can repeat. Positional arguments and unlisted flags do not qualify.
`--body-file` and every `--attach` value must be absolute paths. Other Bash
send shapes retain the existing gate decisions.

The interpreter prefix remains the exact allowlist: bare `node` or `nodejs`
(as found on `PATH`), `/usr/bin/node`, `/usr/local/bin/node`, and the two-token
`/usr/bin/env node`. Direct script execution and other interpreter paths
receive no exception. After all other checks pass, the gate resolves the
interpreter and runs `--version` without a shell, with a two-second timeout.
A bare name is looked up the way the shell does it: every `PATH` entry up to
the match must be absolute (an empty or relative entry gives no exception),
and the candidate is `<entry>/<name>` as written, not normalized, so a `..`
after a symlinked directory leads to the same file the shell runs.
Before it is run, the resolved interpreter is held to the same rule as the
script: if it is a symlink, has a writable path component, or the runner is
root, there is no exception and the interpreter is never executed (so a
`nodejs` that is a symlink, or a `node` in a user-writable directory such as a
version manager's, receives no exception).
A missing interpreter, failed probe or invalid version receives no exception.
The minimum is **22.13.0 on Node 22, 23.5.0 on Node 23, or any Node 24+**;
other versions receive no exception. The history tables of the Node docs
(https://nodejs.org/api/permissions.html, Permission Model, and
https://nodejs.org/api/cli.html, `--permission`) record it as stable from
v22.13.0 and v23.5.0. These minimums are taken from the docs; only v22.22.2
was measured locally.

**macOS gets the exception under the same rules as Linux.** The permission
model was measured there (NOVAMACSEND1209: Darwin 25.5 arm64, Node v22.22.3): every Linux-measured statement on this page held, and the
macOS-specific aliases (letter case, `/tmp` and `/private/tmp`, the
`/System/Volumes/Data` firmlink) were all refused, none widened a grant.
What decides on a Mac is the interpreter rule above:

- It works only with a root-owned node that is a real file, for example at
  `/usr/local/bin/node`. The official nodejs.org macOS installer is expected
  to put one there; that installer was not measured. If a Homebrew directory
  comes first on `PATH`, the command must name `/usr/local/bin/node`
  explicitly.
- A Homebrew node (`/opt/homebrew/bin/node` is a symlink into a user-owned
  tree) and an nvm node (a real file in a user-writable directory) are
  refused, and the gate never runs them.
- A root-owned copy of a Homebrew node binary is not a fix. That binary loads
  its libraries (libuv, OpenSSL, ICU, SQLite and libnode) from the
  user-writable Homebrew prefix, and the gate checks only the binary's own
  path, not the libraries it loads. Use a build that links only system
  libraries (check it with `otool -L`).
- The granted script follows the same rule: it must sit in a root-owned
  directory, and its path must be written without symlinks (on macOS `/tmp`,
  `/var` and `/etc` are symlinks into `/private`).

This is a belt against accidental loading, not a sandbox against
malicious code: the script is hash-bound and Node refuses reads outside the
list, writes and child processes. Network is open in the measured runtime;
the trust boundary for `NODE_OPTIONS` and shell start-up files is unchanged.
The exception continues to trust them as the agent's own process does; from
`PATH` it only takes an interpreter that passes the rule above.

## Recipients and approval

Both modes require ledger-verified `--to` and `--cc` recipients. These two flags
are the only recipient channel the gates verify and hash. The gates refuse an
entry that names `--bcc`, `--reply-to`, `--from`, `--sender` or `--return-path`;
any other flag through which the granted script could name an address is
outside the gates' view, so the owner must not grant one. A draft does
not consume approval. For an enabled entry the scaffold also installs the
separate email approval hook, using the project's existing matchers and
fail-closed timeout wrapper.

A send follows `email_send` levels -- an owner decision (2026-11-17): the
grant's send mode FOLLOWS the install's `email_send` autonomy level, and the
grant itself never adds a per-letter approval requirement. Level 1 denies;
level 2 keeps the usual per-envelope approval -- an unconsumed written
approval within 1800 seconds for the exact envelope hash; level 3 sends
autonomously. An "always require envelope approval regardless of level"
variant was considered and rejected by the owner (2026-11-17). The hash
covers recipients, subject, body-file content and each attachment's digest,
name and size through the existing envelope canon. Standing-recipient
approvals cannot replace this per-envelope approval. Unreadable body or
attachment files deny. Allowing the send gate exception only passes that
hook; other hooks still decide independently.

## Envelope digest

Send mode requires exactly one `--envelope-sha256 <64 lowercase hex>`;
missing, repeated or malformed values get no exception. Draft mode refuses
this flag entirely because drafts are not approval-bound. The JS send gate
checks only this shape; the Python approval hook verifies the digest against
the current body and attachment bytes before checking approval.

The **script envelope digest v1** is the lowercase hex sha256 of the UTF-8
bytes of the following text. Every line ends in exactly one LF (`\n`),
including the last line, with no other characters. Recipient and subject
values are exactly the parsed command-line values (empty when absent); the
parser refuses CR and LF in commands. Body and attachment hashes cover raw
file bytes. Attachment lines follow command-line order; no attachments means
no `attach=` lines.

```text
marveen-script-envelope-v1
to=<--to value, or empty>
cc=<--cc value, or empty>
subject=<--subject value, or empty>
body=<lowercase hex sha256 of --body-file bytes>
attach=<lowercase hex sha256 of --attach bytes, one line per attachment>
```

The owner must check this contract before granting a script: the script reads
each file ONCE, computes this digest over exactly those bytes, refuses to send
(non-zero exit, nothing sent) if it differs from `--envelope-sha256`, and sends
exactly the buffers it hashed. This re-verification closes the interval between
the hook's check and the script's reads. The approval envelope and its existing
`content_anchor` hash remain unchanged.

Reference implementation using only Node built-ins, with `ex` containing the
parsed values (`bodyFile`, `attach`, `to`, `cc`, `subject`, `envelopeSha256`):

```js
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
function readVerifiedEnvelope(ex) {
  const body = readFileSync(ex.bodyFile);
  const attachments = ex.attach.map(path => readFileSync(path));
  const lines = ['marveen-script-envelope-v1',
    `to=${ex.to ?? ''}`, `cc=${ex.cc ?? ''}`, `subject=${ex.subject ?? ''}`,
    `body=${sha256(body)}`, ...attachments.map(data => `attach=${sha256(data)}`)];
  const digest = sha256(Buffer.from(lines.join('\n') + '\n', 'utf8'));
  if (!/^[0-9a-f]{64}$/.test(ex.envelopeSha256 ?? '') || digest !== ex.envelopeSha256)
    throw new Error('Envelope changed; refusing to send');
  return { body, attachments }; // Send exactly these buffers; never re-read files.
}
```

Let a verification error terminate with a non-zero exit before any send.

## Self-gated scripts

Some scripts are themselves the approval gate: they refuse to send until the
human they serve approved that exact message (for example a reply code bound
to a stored draft). For such a script the operator can add a top-level
`selfGated` map next to `agents`:

```json
{
  "selfGated": {
    "<agent-name>": {
      "scripts": [
        { "path": "/absolute/path/to/sender.mjs", "sha256": "<64 lowercase hex>" }
      ],
      "modes": ["code", "send"],
      "valueArgs": ["--draft-id", "--code"],
      "repeatableArgs": [],
      "booleanArgs": [],
      "readFiles": ["/absolute/path/to/config.json"],
      "readDir": "/absolute/path/to/read-dir",
      "writeDir": "/absolute/path/to/state-dir"
    }
  }
}
```

The gate passes such a run without a recipient check, an envelope digest or
an approval-hook binding. Everything else of the script grant stays: the
content hash and loader scan on every invocation, the unwritable and
symlink-free script path, the exact interpreter list and its trust rule (on
macOS as on Linux), `--permission` and the Node version floor.

The limit of this grant: the script's proof of approval (its stored draft,
reply code or state under `readFiles`, `readDir` and `writeDir`) lives where
the agent's own uid can read and write it with plain shell commands. A
`selfGated` grant therefore stops an accidental send, not a send without the
human: it does not hold against an agent that sets out to send on its own.
Grant it only where catching an accidental send is the goal.

A `selfGated` grant follows the `email_send` autonomy level like an `agents`
grant does (owner decision 2026-11-17): at level 1 (signal-only) the gate
denies the run outright, however self-gated the script is -- the script being
its own approval gate does not lift an install-wide signal-only setting. The
level is read per invocation from `store/autonomy-config.json` with the same
fail-closed-but-recoverable fallbacks as `email-approval-gate.py`: a missing
category, an unreadable config or a malformed level all mean level 2, so a
broken config keeps the grant usable instead of silently locking it out. The
conversion mirrors the Python gate's `json.load` + `int()` semantics --
booleans count as 0/1, numeric strings convert (with Python's own whitespace
set and any Unicode decimal digit), `null`/blank/fractional values fail closed
to 2, a boolean `maxLevel` clamps (Python `isinstance(True, int)`), and a
`NaN`/`Infinity` token elsewhere in the file does not change the result; an
integer literal beyond the double range (`-1` followed by 309 zeros) clamps to
1 or 3 like Python's exact int. Where the two readings still differ, this gate
is the stricter one: a float `maxLevel` such as `1.0` clamps here but not in
Python (JSON cannot tell `1.0` from `1` after parsing), a non-object entry
before `email_send` is skipped here but fails the Python read to level 2, and
a value Python cannot convert converts here -- a digit string longer than
Python's 4300-digit `int()` limit, a decimal digit newer than the Python
interpreter's Unicode version (this holds while node's Unicode version is not
older than Python's), and a float literal beyond the double range. So the
gate never reads level 2 or 3 where the Python gate reads level 1; an upward
difference goes only from Python's level 2 (a failed read) to 3 here, which
allows the send on both sides.

The entry differs from an `agents` entry in these points only:

- `modes` are any words of lowercase letters, digits and `-` (first a letter).
- No envelope or recipient flag at all: `--to`, `--cc`, `--subject`,
  `--body-file`, `--attach` and the gate-reserved flags invalidate the entry.
- `readDir` and `writeDir` (optional) each name ONE exact directory. The
  `readFiles`, `readDir` and `writeDir` paths are absolute and canonical: no
  empty, `.` or `..` component, no trailing `/`, no `,`. A `scripts[].path`
  only has to be absolute, but a non-canonical one never matches, because the
  run's read grant for the script must itself be canonical.

The matching invocation is `node --permission`, then `--allow-fs-read=<path>`
and `--allow-fs-write=<path>` words in any order, then the script, one
declared mode and the declared flags. The reads must include the script and
may name only the script, `readFiles`, `readDir` and `writeDir`; the only
write is `writeDir`. Each flag appears once, except a `repeatableArgs` flag,
and no value starts with `-`. A granted directory must exist as a real
directory that is its own real path; a `readFiles` path must be a regular
file or absent, as for `agents`. Measured on Node 22.22: a directory grant
covers its whole subtree, a write grant gives no read (hence `writeDir` may
also be read), a `,` stays part of the path, and `node:sqlite` opens a
database file without any read grant, so the read list does not bound
database access.

An agent named in `agents` (even by an invalid entry) gets no `selfGated`
grant, so the py approval gate and the scaffold, which read `agents` only,
never meet a self-gated run. Removing the `selfGated` entry revokes it on the
next invocation; no respawn is involved.

## MCP send_email grants (`mcpSend`)

Issue #3581. A top-level `mcpSend` map opens ONE named MCP `send_email` tool for
ONE named sub-agent, and only through a per-letter approval. Without a grant
every MCP `send_email` stays denied for every sub-agent, as before.

```json
{
  "mcpSend": {
    "botond": [
      { "server": "posta-info", "tool": "send_email",
        "pin": { "type": "http", "url": "https://mcp.example.test/posta-info",
                 "headersSha256": null } }
    ]
  }
}
```

- The tool name must be exactly `mcp__<server>__<tool>`. The server name may hold
  only `A-Z a-z 0-9 _ -`, may not hold `__`, may not start or end with `_`, and may
  not start with `plugin_` or `claude_ai_`; `tool` is
  `send_email`. At most 16 items. An invalid item drops the agent's whole list.
- `pin` is the server's whole definition, as a closed key set:
  `{"type": "http"|"sse", "url": "https://...", "headersSha256": <hash>|null}` or
  `{"type": "stdio", "command": "<absolute path>", "args": [...], "cwd": "<absolute path>"|null, "envSha256": <hash>|null}`.
  `env` and `headers` hold secrets, so the pin carries the sha256 (64 lower-case
  hex) of their canonical JSON: keys sorted by code point, no whitespace, UTF-8.
  `null` means the definition has none, or an empty object. A missing key or a
  malformed hash makes the grant invalid.
- Make the pin with the read-only printer, never by hand:
  `node scripts/email-send-gate.mjs --print-mcp-pin <agent> <server>`. It reads
  the same layers as the gate, refuses a name defined differently in two
  layers, and prints the pin JSON. It never prints an env or header value, and
  its refusals name keys only. After a secret in `env` or `headers` changes, the
  pin must be printed and set again.
- On every call the gate reads the agent's MCP config layers
  (`agents/<name>/.mcp.json`, the install root's `.mcp.json`,
  `agents/<name>/.claude-config/.claude.json` and the session config dir's
  `.claude.json`, user-level and every project map). Every definition of the
  server name must be the pinned one: only the keys `type`, `command`, `args`,
  `env`, `cwd` (stdio) or `type`, `url`, `headers` (http/sse) may stand in it,
  any other key is refused, `env` and `headers` values must be strings and hash
  to the pin, and `cwd` must equal the pin. No definition, an unreadable layer
  or another definition anywhere means deny.
- The send passes the send gate only when ALL of these hold:
  - the `email_send` level is exactly 2: level 1 sends nothing, and level 3 is
    refused too, because the grant means a per-letter approval;
  - the py approval gate is bound in the agent's settings (the scaffold binds it
    for a valid `mcpSend` grant, as for an `agents` grant; respawn after adding
    one);
  - the call carries only `to`, `cc`, `bcc`, `subject`, `body`, `reply_to_uid` and
    `reply_to_folder` (the fields the approval anchor covers; any other non-empty
    field is refused), `to` is not empty, `subject`, `body`, `reply_to_uid` and
    `reply_to_folder` are strings when present, and `subject` and `body` are not
    both empty;
  - every recipient is one parseable address in the recipient ledger (`bcc`
    included).
- The py approval gate then needs an approved, unused `email_send` approval for
  the exact envelope: to, cc, bcc, subject and body, and for a reply the
  original message (`reply_to_uid` and `reply_to_folder` join the anchor as
  `reply_to`). The approval is used once, within 30 minutes of the decision.
- The anchor also carries `sender_tool`, the full tool name
  (`mcp__<server>__send_email`), when a grant in the store names that tool
  (MCPSENDANCHOR1218). The same letter through two granted servers has two
  anchors, so an approval given for one is not consumed by the other. The owner's
  card shows it as "Küldő eszköz" / "Sending tool", never as the account. A tool
  no grant names keeps its anchor byte for byte. Granting a tool changes the
  anchor of its pending requests, so check for open approved requests before
  issuing or removing a grant.
- Known limit: the gate checks the config files at the call. The running server
  is the one the session loaded at its start. A `${VAR}` reference in a
  definition is pinned as its raw text; its resolved value comes from the
  session's start environment, which the config layers do not hold. Writing the MCP config is refused
  to sub-agents by the db-write gate. That is a text-based brake, the same
  boundary as the script grants.
- Known limit: a key repeated in a config layer's JSON is read as the gate's
  `JSON.parse` reads it, the last one wins. Whether Claude Code reads it the same
  way is not measured; writing the config is the db-write gate's brake above.
- Known limit: a machine-level managed MCP config is outside this check. Only an
  administrator can write it, which is outside the threat model.
- Known limit: a token in an http `url`'s query part stands in the pin and in
  the printer's output in the clear. That is the same exposure as in `.mcp.json`
  itself; keep secrets in `headers`, which the pin carries as a hash.

### The approval on the owner's Gromzo app

The level-2 deny prints the approval recipe and the envelope as one ASCII-only
JSON line (also from the scripted senders' `sender_check.py`). Filed with
`marveen-api.sh approval-request ... --payload-file`, the request goes to the
owner's Gromzo Decisions tab, rendered only from an envelope the server re-hashes
to the request's `content_hash`; the dashboard stays the fallback. Without the
payload it is decided on the dashboard only, and the main agent is alerted when
the install takes Gromzo decisions.

- The "Kérte: <name>" line is the request's self-declared `agent_id` (the fleet
  shares one token). The server keeps it to an agent-name shape; it does not
  authenticate it. The py gate consumes an approval by the letter's anchor, not
  by the requester, so the owner decides on the letter shown, not on the name.
- The full letter (a quoted third-party passage included) stays in the mxd
  decision row for 30 days and in the Gromzo room history with no expiry.
- mxd refuses a dashboard row over 32 KiB in all (keys and values, in bytes) with
  `too_large`. Such a letter's card does not go out: the main agent is alerted
  with the code and the request id, and the request is decided on the dashboard.
- The letter text goes into the row body as it is, not escaped. How the app
  draws the body (plain text or markdown) is the app's side.

## Revoke

Remove the agent's entry. The next spawn rewrites its settings and removes
the scaffold-owned approval hooks; startup governance repair also reconciles
them. The send gate reads the config for each invocation, so a removed grant
stops matching immediately.
