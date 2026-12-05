# Delivery processing observations

The existing delivery check proves that a keyboard delivery reached a transcript.
The additional progress guard checks whether that delivered message has started
being processed. A prompt appearing on its own is not processing evidence.

After the configured grace period, a local idle recipient with a still-open
message can produce an internal diagnostic for its configured `team.reportsTo`
leader, falling back to the installation's main agent. The guard never sends a
human-channel notification. Its own diagnostic messages are excluded from
watching, preventing notification loops.

The guard sends no prompts, performs no restart, changes no message envelope,
and changes no message status. A refusal is a diagnostic to inspect, never an
instruction or authorization to retry a refused request.

## Evidence and limits

- An exact message-id anchor must occur in a real user prompt or a consumed
  Claude queued-command attachment. A quoted assistant/tool result cannot
  establish that anchor.
- Subsequent assistant/tool activity counts as processing; closed messages
  also stop their watch. This detects a failure to begin processing, rather
  than completion or the correctness of a later task result.
- Claude and Codex session files are classified separately. An anchor from
  one session cannot be joined to another session's assistant response.
- When Codex instances share a session root, the first `session_meta` record
  must identify the recipient's working directory before its transcript is
  accepted. Only a bounded first line is read for this selection.
- A known refusal banner on an idle pane, together with the message anchor,
  is an independent diagnostic. A genuine anchored assistant refusal is also
  recognized. Pane text is an imperfect observation: inspect the session
  before deciding what to do. Quoted wrappers, code fences and inline mentions
  are excluded from banner recognition within the bounded pane tail.
- A technical idle-stall diagnostic additionally requires positive turn,
  child-process and actual activity-clock evidence. Unknown observations are
  silent. The existing child probe supports same-user Claude sessions only;
  **Codex currently receives processing/refusal observations, with technical
  child-process proof left unknown.** Generic technical recovery is outside
  this change.
- Remote hosts and unsupported or unreadable observations remain silent.
  The mutable message status and leader are checked again before notification.
- `unseen` (no message anchor found in any transcript) deliberately remains
  silent here. The existing arrival check handles messages that never reached
  a transcript, including a prompt typed but not submitted.

Each recipient has a bounded queue and one serialized timer. Busy or unknown
observations retry at a one-minute cadence. At most 128 recipients and 32
message ids per recipient are retained, for at most 24 hours. Successful
alerts are limited per recipient, including when a previous watch expires.
Cooldown-only entries remain bounded and have no timer.

Repeated diagnostics are intentional reminders while a delivered message
remains unprocessed. The same message and reason may alert again after the
per-recipient cooldown, 30 minutes by default, for at most 24 hours. Every
message to that recipient shares the cooldown. Closure or observed processing
stops that message's reminders; a repeat never requests or authorizes recovery.

The queues are in memory. A dashboard restart discards current watches;
subsequent keyboard deliveries create new ones. This version does not scan or
backfill historical delivered rows.

Transcript tails grow through 256 KiB, 4 MiB and 16 MiB, examining at most eight
files. Codex ownership selection checks at most 64 candidate headers, up to
256 KiB each, retaining at most eight matches. At most two transcript reads
run concurrently across recipients. Capped, malformed, missing or unreadable
evidence never becomes a positive stall finding.

Alerts contain the recipient identifier, message id, constant reason and
integer age, followed by fixed diagnostic prose. It says what was observed,
that no session or message state was changed, and to inspect the recipient's
transcript and current session. It explicitly says it is not a request to
restart or retry anything. No message, transcript, pane, credential or cursor
content is included.

## Configuration

Set these in the installation's `.env`:

| Setting | Default | Bounds |
| --- | --- | --- |
| `DELIVERY_PROGRESS_GUARD_ENABLED` | disabled | only exact `1` enables observations |
| `DELIVERY_PROGRESS_GRACE_SEC` | `300` | 30–7200 seconds |
| `DELIVERY_PROGRESS_ALERT_WINDOW_MIN` | `30` | 1–1440 minutes |

The first release is opt-in: set `DELIVERY_PROGRESS_GUARD_ENABLED=1` to enable
observations. Unset, empty, `0`, `true`, `yes` and `01` remain disabled.
Timing values are loaded when the first watcher is created. Restart the
dashboard to apply changed timing values. Disabling is also rechecked before
queued observations or notifications, so it blocks an already-queued alert.
Disabling does not close any message or acknowledge any work.

No additional API credentials, model calls, database schema or external
service is required.
