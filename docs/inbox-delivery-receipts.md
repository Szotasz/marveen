# Inbox delivery receipts (protocol 2)

How the main agent's inter-agent inbox reaches its context without losing
messages. The hook is `scripts/hooks/inbox-drain.py` (UserPromptSubmit); the
other end is the dashboard's per-agent drain-inbox endpoint.

## Protocol

On every main-agent turn, within one 8-second budget shared by all requests:

1. `GET` the endpoint. The server answers `{"protocol": 2}`. Anything else and
   the hook stops: no output, no POST.
2. `POST` `{"protocol":2,"action":"reserve"}`. The server answers
   `{"protocol":2,"count":N,"text":"...","receipt":R}` and **leases** the N
   messages (at most 10) to that receipt.
3. The hook prints the text to stdout, which the host prepends to the context.
4. Only after a successful flush: `POST` `{"protocol":2,"action":"ack","receipt":R}`.

A message is marked delivered only when its receipt is acknowledged.

## Semantics: at-least-once

- Delivery is **at-least-once**, never exactly-once. If the print fails, the
  request times out, or the ACK is lost after the text was already printed, the
  messages are not marked delivered.
- A reserve holds a **30-second server lease**. An unacknowledged batch becomes
  available again when the lease expires and is offered again on the next turn,
  with the same message ids.
- Consequence: a message whose ACK was lost can be printed a second time. A
  repeat is accepted; a silent loss is not.

## Version compatibility

The hook and the server form one bundled protocol version and are upgraded
together. If they are briefly mismatched, delivery pauses without consuming
anything:

- **New hook, old server**: the GET does not answer protocol 2, so the hook
  makes no POST at all.
- **Old hook, new server**: the server rejects the legacy empty POST.

In both cases the messages stay pending until both sides match again.

## Authentication

Unchanged and main-only: the hook reads the install's dashboard token file and
sends it only to the local dashboard endpoint; redirects are refused. Nothing
here authorizes a deployment.
