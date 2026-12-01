# Sending a Gmail draft after the owner's approval (GMAILSENDDRAFT1201)

`scripts/gmail-send-draft.py` sends ONE existing Gmail draft, the one the owner said "send it" about, without the owner
opening Gmail. It is a sender of this project, like `scripts/support-mail/send.py` and `scripts/graph-mail.ts`: it
checks the letter itself (`scripts/hooks/sender_check.py`), and the main agent's mail gate passes its literal call
through.

```
python3 scripts/gmail-send-draft.py --draft-id <id>
```

## Why

A draft-send call (a Gmail connector's `send_draft`, or a script that calls `drafts.send` with an id) carries only a
draft id. The mail gate sees no recipient and no text, so it cannot bind an approval to anything and refuses the call
fail-closed. Before this sender, the owner had to send an approved draft himself.

## What it does

1. `drafts.get` with `format=raw`: the draft's RFC 822 bytes.
2. It reads the letter from THOSE bytes: To, Cc, Bcc, From (the account; without a From, the Gmail profile address),
   the subject, the one `text/plain` body, the sha256 of the HTML body, the name and sha256 of every other part
   (attachments, inline images), and the thread when the draft is a reply. A draft it cannot read as one letter is
   refused: no To, two From headers, a `Resent-*` header, an address it cannot parse, or not exactly one
   `text/plain` body.
3. `sender_check.py` on that letter: the copy audit, the recipient ledger when it is on, the `email_send` level. At
   level 2 the approval whose `content_hash` is the anchor of this envelope is used, once, within its window. The
   standing recipient list never applies to a letter with a Bcc.
4. `messages.send` with the same raw bytes and the thread. It never calls `drafts.send`, which would send the draft as
   it is when Gmail gets the call: a draft edited between the read and the send would go out unapproved.
5. The draft is deleted. If the delete fails, the sender says so and exits 5; the letter has already gone out.

## Asking for the approval

At level 2 the first run is refused. The refusal prints the anchor and the envelope as `action_payload` JSON
(`{"envelope": {...}}`). File the request with both:

```
bash scripts/marveen-api.sh approval-request <agent> email_send 3600 <description-file> \
  --content-hash <anchor> --payload-file <the JSON in a file>
```

The server then verifies the letter (`src/approval-envelope.ts`, `verifiedEnvelope`) and shows the owner the letter
itself rather than the agent's description: on the dashboard, and on a channel that decides with buttons. After the
approval, run the same command again.

## Configuration

Only from the project `.env`. Environment variables are not read, because the sending account is part of the letter.

| Key | Value |
|---|---|
| `GMAIL_SEND_DRAFT_CLIENT_VAULT_KEY` | vault id of the OAuth client JSON (`client_id`, `client_secret`; the Google download with `installed` or `web` works too) |
| `GMAIL_SEND_DRAFT_REFRESH_VAULT_KEY` | vault id of a refresh token with the `gmail.compose` scope |
| `WEB_PORT` | the dashboard port (default 3420) |

## Boundaries

- Network: a closed list of requests (the token refresh, this draft's read, the profile, `messages.send`, this
  draft's delete, and the two vault reads on the loopback dashboard). The sender uses no proxy from the environment
  and follows no redirect.
- A sub-agent cannot run it: `scripts/email-send-gate.mjs` and its Python twin treat any segment that names
  `gmail-send-draft.py` as a send.
- Exit codes:

  | Code | Meaning |
  |---|---|
  | 0 | sent |
  | 2 | usage error |
  | 3 | refused (the reason is on stderr) |
  | 4 | the Gmail call failed (for a failed `messages.send`, the approval is already used) |
  | 5 | sent, but the draft is still there |
