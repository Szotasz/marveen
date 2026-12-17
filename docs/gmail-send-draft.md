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
2. It reads the letter from THOSE bytes:
   - To, Cc and Bcc;
   - the account, which is the Gmail profile address of the token's mailbox (a From that names another address is
     refused);
   - the subject and the one `text/plain` body;
   - for an HTML body, its sha256, the text it shows, every image with its source, and every link target. These
     join the approved text after the plain body, always; the text never claims the two are the same. A fixed line
     closes them: "A HTML formázása elrejthet vagy hozzátehet szöveget; a kivonat nem bizonyítja, hogy a címzett
     pontosan ezt látja." The HTML must fit a CLOSED vocabulary, because a block list of tricks missed new forms
     three times in review:
     - Elements: ordinary text, link, image and table elements. There is no style element, frame, form, svg,
       object, script or template.
     - Attributes: a fixed list; `hidden`, `srcdoc` and `on...` attributes are not on it.
     - Style properties: a fixed list; `visibility`, `content`, `position` and `opacity` are not on it. A style
       value may not hold a backslash escape, a comment, `url()` or `@`.
     - Text only where it is visible: no text inside `display:none`, a font size or line height near zero, a box of
       a few pixels, or a colour too close to its background (contrast below 2:1). Such elements without text are
       allowed: a mail signature's spacer cells use them.
     - No bidi control characters and no conditional comments.
     - Only properly nested HTML, because a browser re-parents misnested markup. Each end tag must close the element
       opened last, and nothing may stay unclosed. A block inside `<p>`, an `<a>` inside `<a>`, and text inside a
       table outside a cell are refused.
     - No negative lengths (`margin-left:-9999px`).

     Measured before the merge request: the owner's mail signature, and 51 real letter bodies assembled the way the
     install's draft writer assembles them (body plus signature), all pass.

     Anything else is refused as undecidable.
   - the name and sha256 of every other part (attachments, inline images);
   - for a reply, the thread and the `In-Reply-To` and `References` values. A letter that is not a reply is sent
     without a thread.

   The top-level headers are a closed list: To, Cc, Bcc, From, Subject, Date, Message-ID, In-Reply-To, References,
   MIME-Version, Content-Type, Content-Transfer-Encoding, Content-Language, and X- headers without an address in
   them. Any other header (Reply-To, Sender, Return-Path, Disposition-Notification-To, Resent-*, ...) is refused,
   because the approval would not cover where the letter or its answers go. The sender also refuses a draft with:
   - a single-valued header that appears twice;
   - a header line that is not well-formed (`Bcc : x`);
   - no To;
   - an address it cannot parse;
   - not exactly one `text/plain` body;
   - more than one HTML body;
   - a part that is neither the `text/plain` nor the HTML body and has no file name (a mail client may show such a
     part in place of the body or next to it); it can go out only as a named attachment;
   - a MIME structure or a header the parser reports as defective (for example a multipart without its boundary).

   In the HTML extract, an element's `title` attribute (shown on hover) is listed as `[cím (title): ...]`.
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

The sending credentials live in the vault under two fixed ids:

| Vault id | Value |
|---|---|
| `mail-send-gmail-client` | the OAuth client JSON (`client_id`, `client_secret`; the Google download with `installed` or `web` works too) |
| `mail-send-gmail-refresh` | a refresh token with the `gmail.compose` scope |

No generic vault path serves them: the value route answers 403, `resolve` refuses them, a binding to an env var or a
header is refused with 400, `scripts/vault-resolve.mjs` and `scripts/vault-headers-helper.mjs` refuse them, and an
agent's own token cannot read them. Every `mail-send-` id is treated this way (`isMailSendSecretId`,
`src/web/vault-acl.ts`).

The sender never reads them. It asks the dashboard for an access token (`POST /api/mail/gmail-send-draft/token`, with
the shared dashboard token from `store/.dashboard-token`). The dashboard exchanges the refresh token with Google in its
own process (`src/web/mail-send-token.ts`) and answers with the access token only (`Cache-Control: no-store`). The
route accepts the owner's session and the shared token; a sub-agent's own token gets 403.

From the project `.env`, only `WEB_PORT` is read (the dashboard port, default 3420). Environment variables are not
read, because the sending account is part of the letter.

Remaining risk: whoever holds the shared dashboard token can ask for an access token, which works until Google's own
expiry. The refresh token and the client secret do not leave the dashboard process.

## Boundaries

- Network: a closed list of requests (the token request on the loopback dashboard at the `.env` port, this draft's
  read, the profile, `messages.send`, and this draft's delete). No request goes to the vault or to Google's token
  endpoint. The sender uses no proxy from the environment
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
  | 6 | `messages.send` got no HTTP answer, so it is unknown whether the letter went out. The approval is already used: check the Sent folder before sending anything again. |
