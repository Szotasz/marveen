# Kanban + automatic task breakdown

> Every task lives on a card. Drop in a big goal and the assistant breaks it down into subtasks on its own.

---

## 🎯 What it does / why it matters

You don't need to micro-manage the fleet — that's the point of this kanban system. Throw in a large, vague goal ("let's get X done") and the agent automatically breaks it into a subtask hierarchy, assigns the right owner, and tracks progress. You see the result and milestones, not the internal steps.

Two things make it special:

1. **Automatic breakdown:** the LLM turns a task into a card hierarchy (linked with `parent_id`), which you can approve or refine — no need to hold the full to-do list in your head.
2. **Self-driving audit:** every 4 hours the system reviews the board itself — archives old closed cards and follows up with the responsible agent on stalled tasks. You don't need to knock and ask "how's that thing going?"

**Highlight:** card statuses are automatically included in every agent's context. Nobody needs a separate briefing on "where we are" — everyone sees the full picture and picks up where the other left off.

---

## 🛠 How it works

### Storage

SQLite (`store/`): `kanban_cards` (id, title, status, project, work_kind, priority, assignee, sort_order, archived_at, timestamps) + `kanban_comments` (card-level log).

- **Statuses:** `planned`, `in_progress`, `waiting`, `testing`, `done`
- **Priorities:** `low`, `normal`, `high`, `urgent`
- **`test_steps`:** the tester's numbered, short steps. A field of its own rather than a paragraph of `description`, because the two answer different questions: the description is what the task IS, this is how to check it is done. `POST`/`PUT` write it like any other field, the dashboard shows it as its own block on the card detail, and marks it while the card is in `testing`.

### Automatic breakdown

For a new large task, a single LLM call (headless `claude -p` via the existing subscription, no external API key) proposes a subtask hierarchy as cards linked with `parent_id`. The user/orchestrator approves, refines, or rejects.

### 4-hour audit

Scheduled task (at 8/12/16/20) relying on a state file (`last_audit_at`):
1. Archive cards closed 7+ days ago.
2. Stalled task = `in_progress` that hasn't moved since the previous audit (`updated_at < last_audit_at`) → message to the responsible agent.
3. Behaviour governed by [progressive autonomy](heartbeat-autonomy.md) level (3: acts; 2: suggests; 1: only notifies).

### Kanban-first workflow

Every project task runs on a card: the orchestrator records it as a card, delegates to the responsible agent (`assignee`), who updates status and comments back. Meta-tasks (like the audit itself) don't get cards.

### Skipping the wake-up (`KANBAN_DISPATCH_SKIP_AGENTS`)

Moving a card to `in_progress` wakes its assignee by default. If an agent should not be woken that way (for example because it hands work out itself, or because something else delivers its tasks), add its name to `KANBAN_DISPATCH_SKIP_AGENTS` (comma-separated; `.env` or the Settings page, no restart needed). The list is empty by default, and while it is empty, nothing changes. Names are matched the way the assignee is (case does not matter). On the Settings page, only names made of letters, digits, `_`, `.`, and `-` can be saved; if the main agent's display name looks different, enter the main agent's id instead. A value written straight into `.env` is not checked: a malformed entry (for example a name with a space inside) is read as one name that matches no agent, so the agent meant to be skipped is still woken. The value is read at the moment of the move. The list is not retroactive: it has no effect on a card that was already woken, and after the list is emptied, a skipped card that is still `in_progress` wakes its assignee once on the next move. A skip does not mark the card as woken, so after a later handover the move wakes the new assignee once. A listed agent whose session is down raises no "not delivered" alert. The list does not affect the unblock notice (`[Kanban feloldva #…]`). A misspelled but well-formed name is accepted and has no effect.

### Claim lock, unblock, done evidence

Moving a card to `in_progress` does not stop two agents from picking up the same card (both can see it free). For installs that want that guarantee there is an atomic claim. It is opt-in and off by default: enable it with `KANBAN_CLAIM_LOCK=1` (`.env` or the Settings page, no restart needed). While it is off, `/claim` and `/release` answer 404 with `reason: "claim_lock_disabled"`, no `claim_warning` is added, and nothing requires an agent to claim before it works. While it is on, the dispatch an assignee gets when its card moves to `in_progress` includes the claim call as the step before the work starts.

```
POST /api/kanban/:id/claim    {"agent":"NAME","ttl_seconds":7200}  -- 200 claimed/renewed, 409 held by another (the body names holder and expiry)
POST /api/kanban/:id/release  {"agent":"NAME"}                     -- 200 released (released: true|false), 409 if someone else holds it; {"force":true} is the operator override
```

- The claim is a single conditional UPDATE (compare-and-set): of any number of concurrent requests exactly one wins.
- TTL: 2 hours by default (`ttl_seconds` between 60 and 86400). An expired claim can be taken over by anyone, and the takeover leaves a system comment on the card. The same agent claiming again renews.
- By any path (API, drag, raw SQL) the claim is released (trigger) on `done`, on archiving, on entering `waiting` or `testing`, and when the `assignee` changes to someone other than the holder (handoff). Moves within `in_progress` and renewals keep it.
- Cards in `GET /api/kanban` carry `claimed_by`, `claimed_at`, `claim_expires_at`. A PUT never writes them.

Dependency unblock: when a card becomes `done` through /move or PUT, every `waiting` card for which it was the last open blocker (`/api/kanban/:id/blockers`) moves back to `planned` with an automatic comment. The response's `unblocked` field lists them.

Done evidence (soft gate): if a card becomes `done` through /move or PUT with no non-`system` comment since its latest move to `in_progress` (since its creation if it never went there), the response carries `evidence_warning`. The move still succeeds. With the claim lock on, moving a card claimed by another agent to `in_progress` adds `claim_warning`.

The unblock (`waiting` -> `planned`, the `unblocked` field) and the done-evidence warning live ONLY in these two HTTP routes (`POST /api/kanban/:id/move` and `PUT /api/kanban/:id`), not in `moveKanbanCard` and not in a trigger. There is a third entry point, `POST /api/kanban/:id/notify-unblocked`, which the card script (`scripts/kartya-es-ertesites.py`) calls after it closes a card directly in SQLite. It runs the same unblock notice as the two routes: a system comment on each freed card and, where the dispatch rules allow, a message (`resolveKanbanDispatch` in `src/kanban-dispatch.ts` decides the recipients). It does not move a `waiting` card to `planned`, and it adds no `evidence_warning`. For a card that is not `done` it answers 409. A writer that closes a card without calling any of the three (a later internal caller, or a script that writes SQLite directly) sends no unblock notice, unblocks no dependent card and gets no `evidence_warning`. A writer that calls only `notify-unblocked` gets the notice, but not the move back to `planned` or the `evidence_warning`: for the move it has to close the card through `/move` or PUT, or move its waiting dependent cards to `planned` itself, and the `evidence_warning` comes only from those two routes. (Releasing the claim is different: a trigger does that, by any path.)

### Access

Direct SQLite, or the dashboard kanban interface. Card status is automatically included in every agent's context.

### Role table: who may take which card

`store/szereptabla.json` is the owner's file: for each agent it says which kind of work it may do on which project. Without the file nothing changes, every card goes as before.

```json
{
  "mod": "figyelmeztet",
  "munkafajtak": ["kód", "átnézés", "szöveg"],
  "projektek": ["projekt-egy", "projekt-kettő"],
  "ugynokok": {
    "agent-a": { "munka": { "kód": ["projekt-egy"], "átnézés": ["*"] }, "megjegyzes": "..." },
    "agent-b": { "munka": {} }
  }
}
```

- **The keys:** `munkafajtak` are the kinds of work, `projektek` the projects, `ugynokok` the agents, `munka` the projects of each kind, `megjegyzes` a free note.
- **`mod`:** with `figyelmeztet` (warn) the card goes through and gets an automated comment (`[SZEREP-FIGYELMEZTETÉS]`, once per card and text). With `megállít` (stop) the card is not created or not changed.
- **`"*"`** means every project, and a card without one too. An empty `munka` means that the agent may take no card. The same goes for an agent the file does not list. Whoever is not an agent (a person, an outside author) is not affected.
- **When a card is checked:** when it is new, gets another owner, kind or project, moves to `in_progress`, or is opened again after it was closed or archived. A title, a comment, a close and running work are left alone.
- **Where it lives:** in database triggers (`src/kanban-roles.ts`), so it holds for every write: the API, the card script and SQL by hand.
- **Changes:** the dashboard loads the file within a few seconds. With a missing or wrong file the table loaded before stays in force. The error is in the log and in the `problem` field of `GET /api/kanban/roles`.

**In the API** `work_kind` and `project` can be given when a card is created, in `PUT` and in `/move`. A refusal is a `409`: `{"error": "...", "reason": "role_refused", "allowed": [...], "kinds": [...]}`, where `allowed` lists who may take the card.

**In the card script** these are `--work-kind` and `--project`. A refusal writes nothing, and for a new card the script prints a ready command that files it without an owner (`--nincs-felelos`). The list of warnings: `python3 scripts/kartya-es-ertesites.py --szerep-figyelmeztetesek`.

**An exception for one card:** when an agent has to take a card the table keeps from it, the owner gives the exception in the Gromzo app. The request: `bash scripts/marveen-api.sh role-exception-request <requester> <card-id> <agent> <reason-file>` (`POST /api/role-exceptions`), only for an open card that has a work kind. After the approval the server writes the exception and puts a comment on the card. It is for one agent and one card, until the card is closed; the table does not change. If the card's title, owner, kind or project changed since the request, no exception is made. An exception already written is tied to the kind and the project: if either changes, it does not count. It is not tied to the title, so it stays on a card renamed later, until the card is closed. An install without Gromzo has no exceptions: there the table has to be changed.

**A card filed by the machine** (from an idea, a subtask, a fleet import) is not lost: if its owner may not take it, it goes in without one, and a comment says whose it was meant to be and why it cannot be theirs. A subtask inherits the kind and project of its parent.

### Card history

Two append-only tables record what changed on a card, and who changed it (the `actor` field of the request):

- `kanban_card_events`: one row per real status transition (`from_status`, `to_status`), written by the `/move` route and by `PUT /api/kanban/:id`. Read it with `GET /api/kanban/:id/events`.
- `kanban_card_field_events`: one row per real change of `due_date`, `assignee`, `priority` or `work_kind` through `PUT /api/kanban/:id`, and of `work_kind` through `/move` too (`field`, `old_value`, `new_value`, as text; `null` when the field was or became empty). A value sent back unchanged writes no row. Read it with `GET /api/kanban/:id/field-events`.

The `actor` of both writes (`PUT /api/kanban/:id` and `POST /api/kanban/:id/move`) is a string or `null`; any other type is refused with 400 before anything is written, and the write and its rows are one transaction. An empty or blank actor counts as none: then a dashboard session's user is recorded, and a token caller's row stays anonymous (`null`).

`POST /api/kanban/:id/move` also takes an optional `expected_status` (compare-and-set). When it is given, the move happens only if the card's current status equals it, checked and written in one statement; otherwise nothing changes and the answer is 409 `{error: "status_conflict", current_status, expected_status}`. An unknown `expected_status` value is a 400, a missing card is still a 404, and without the field the move is unconditional, as before.

The two are kept apart on purpose: every reader of `kanban_card_events` (the stuck-card detector and the status-age queries among them) takes a row there as a status transition. A fleet transfer carries `kanban_card_events`, but not `kanban_card_field_events`.

### Dashboard kanban interface

Key behaviours in the card editor on the web dashboard (`http://localhost:3420`):

- **Comment author default:** the primary human assignee (`owner` type) is pre-selected as the comment author for new comments, not the bot.
- **Add subtask:** parent cards (not subtasks themselves) show a "New subtask" form. The new subtask inherits the parent's current status. Adding a subtask to a `done` parent is not allowed.
- **Delete subtask:** each subtask row shows a Delete button with a confirmation dialog. The button is hidden when the parent is `done`.
- **Parent assignment editing:** in the subtask detail view (`planned` and `waiting` status only), a dropdown lets you change or detach the parent task. It appears in the card properties row, full-width.

### Stuck cards -- visual indicators

Every non-done card automatically shows a visual warning when it hasn't moved for a while:

**Left-side coloured stripe** -- visible at a glance:

| Colour | What it means |
|--------|--------------|
| Yellow | Unchanged for 1 day -- worth keeping an eye on |
| Orange | Unchanged for 3 days -- will soon need attention |
| Red (pulsing) | Unchanged for 1 week -- stuck, needs immediate attention |

**Hourglass + day counter** (top-right corner) -- e.g. `⏳ 4d` = hasn't moved in 4 days. Hover to see the exact timestamp of the last change.

Cards in `done` status show no indicators -- only active tasks age.

**What to watch for:** if you see many red or orange cards on the board, check them in order: either the task is stuck (the agent didn't receive it or got blocked), or it should be closed or deleted.

### Card aging -- technical details

The dashboard computes an aging level for every non-done card based on the `updated_at` unix timestamp.

**Three tiers, both indicators shown simultaneously:**

| Tier | Default threshold | Left stripe + badge |
|------|------------------|---------------------|
| `warn` | 24 h | yellow |
| `caution` | 72 h | orange |
| `critical` | 168 h (7 days) | red, pulsing |

**Display:**
- Left 3px stripe (`border-left`) — overrides the priority border, uses `--card-aging-color` CSS custom property.
- Top-right `⏳ Xd` / `⏳ Xh` badge — hover tooltip shows the exact last-modified timestamp.
- At critical tier, a subtle CSS `animation: aging-pulse` plays on the badge.
- `done` cards show no indicator.

**Configuration (`.env`):**

```
KANBAN_AGING_WARN_H=24
KANBAN_AGING_CAUTION_H=72
KANBAN_AGING_CRITICAL_H=168
KANBAN_AGING_WARN_COLOR=#c9a000
KANBAN_AGING_CAUTION_COLOR=#d46b00
KANBAN_AGING_CRITICAL_COLOR=#c53030
```

Config flow: `src/config.ts` → `/api/marveen` (`kanbanAging` key) → `window._marveen.kanbanAging` (frontend). The frontend is static (`web/app.js`, no build step) — a server HUP is sufficient to pick up threshold changes.
### Column WIP limits

A WIP (Work In Progress) limit tells you when a column is overloaded -- meaning it has more active tasks than it's sensible to handle at once.

**What you see in the column header**

A round badge at the top of each column shows the current state, e.g. `4/5` (4 cards, limit is 5). The badge colour reflects how close you are to the limit:

| Badge | What it means |
|-------|--------------|
| Grey | Plenty of room, all good |
| Yellow | Approaching the limit -- worth keeping an eye on |
| Orange | One away from the limit -- avoid adding new cards here |
| Red, pulsing | Limit exceeded -- the column is overloaded, resolve something before adding more |

**What to do**

If a column is flashing a red badge, don't push new work into it. Close or move an existing card first. The limit doesn't block new cards -- it's a warning, not a lock.

**How to configure the limit**

WIP limits are set per column in the `.env` file (see the technical documentation for details). If no limit is configured for a column, the badge doesn't appear.

### Column WIP limits -- technical details

Each kanban column accepts an optional card-count ceiling. When set, the existing count badge in the column header switches to `count/limit` format and changes colour based on utilisation:

| State | Condition | Appearance |
|-------|-----------|------------|
| ok | < `WARN_PCT`% | dark grey, no animation |
| warn | >= `WARN_PCT`% (default 80%) | yellow |
| full | exactly at limit (100%) | orange + mild pulse |
| over | exceeds limit | red + stronger pulse + 10% scale |

The badge is implemented by updating the existing `kanban-col-count` span -- no additional HTML element is added.

**Configuration keys (`.env`):**

```
KANBAN_WIP_PLANNED=0        # 0 = unlimited
KANBAN_WIP_IN_PROGRESS=0
KANBAN_WIP_WAITING=0
KANBAN_WIP_DONE=0
KANBAN_WIP_WARN_PCT=80      # % threshold for yellow tier
KANBAN_WIP_OK_COLOR=#6b7280
KANBAN_WIP_WARN_COLOR=#c9a000
KANBAN_WIP_FULL_COLOR=#d46b00
KANBAN_WIP_OVER_COLOR=#c53030
```

Data flow: `src/config.ts` → `/api/marveen` (`kanbanWip` key) → `window._marveen.kanbanWip` (frontend). The frontend is static -- a server HUP is sufficient to apply limit changes.
### Swimlane view

The swimlane view splits the board into horizontal lanes, so instead of one big column you immediately see where cards are piling up -- by owner or by priority.

**What you see**

When grouping is turned on, cards are arranged into horizontal lanes instead of (or within) columns. Each lane starts with a sticky header (always visible while scrolling) showing:

- the assignee's avatar and name (when grouping by owner), or the priority label (when grouping by priority),
- the number of cards in the lane,
- a small chevron icon to collapse the lane.

**Switching the grouping**

A control above the board lets you choose how cards are split into lanes:

- **By owner** -- one lane per assignee, so you can tell at a glance who has how much in flight.
- **By priority** -- cards land in `low`/`normal`/`high`/`urgent` lanes, so urgent work doesn't get lost in the crowd.

Your choice is remembered in the browser, so you don't have to re-select it every time you open the board.

**Collapsing a lane**

If a lane isn't relevant right now (e.g. an assignee with everything closed out), click the chevron in its header -- the lane collapses to just the header (with the card count). Click again to reopen it.

**What it's for**

On a large board with lots of cards, the plain column view gets hard to scan. The swimlane view immediately shows the load distribution -- if cards are piling up for one owner (or at one priority level), you see it at a glance, before reading through each one.

### Swimlanes -- technical details

The kanban board can optionally split into horizontal lanes (swimlanes), grouped by one of two fields: assignee or priority. By default (no grouping) the board uses the usual 5-column layout, unchanged.

**Layout in grouped view:**

Each swimlane is a full-width band containing all 5 status columns (planned/in_progress/waiting/testing/done), but only with cards belonging to that group. A 44px header bar precedes each lane:

- **Left side:** a 28px round avatar (assignee-type color + initial, or a priority-color marker with no text), followed by the bold name/priority label.
- **Right side:** a card-count badge (total cards in the lane across all statuses), followed by a chevron button (▼/▶) to collapse the lane.

The header uses `position: sticky` (both top and left), so it stays in view during both horizontal and vertical scrolling. A 2px dashed separator runs between lanes.

**Grouping key:**

- **By assignee:** based on the card's `assignee` field, matched case-insensitively against the `/api/kanban/assignees` list; unmatched or missing assignees fall into an "Unassigned" catch-all lane.
- **By priority:** based on the card's `priority` field (`urgent` > `high` > `normal` > `low` order).

Empty (cardless) swimlanes are not rendered.

**Persistence:**

The grouping choice is stored in `localStorage` (key `marveen.kanbanGroupBy`), so the user's last choice survives a page reload in that browser and overrides the `.env`-configured default. Lane-collapse state, by contrast, only lives in the page's in-memory state (cleared on reload), though it survives board refreshes (e.g. card moves, the 30-second auto-refresh).

**Drag and drop:**

The existing card-move logic (status + order) works in swimlane view too, per column -- a card can be dragged into a different status column within its own lane. Dragging into a different lane does not change the card's assignee/priority, only its status.

**Configuration keys (`.env`):**

```
KANBAN_SWIMLANE_DEFAULT_GROUP=none         # none (default) | assignee | priority
KANBAN_SWIMLANE_SEPARATOR_COLOR=           # empty = CSS default (var(--border))
```

Data flow: `src/config.ts` → `/api/marveen` (`kanbanSwimlanes` key) → `window._marveen.kanbanSwimlanes` (frontend). The frontend is static, no build step -- a server restart is enough to pick up config changes.

### Quick filters and labels

Cards can carry coloured labels, which both visually group the board and let you filter with a single click.

**Adding/removing a label**

Open a card, and in the detail view's "Labels" section:

- pick an existing label from the dropdown to attach it to the card,
- or create a new label (name + a colour from the offered palette),
- next to each attached label there's a button to remove it from the card.

**What do the pills at the bottom of a card mean?**

Each card shows up to 3 attached labels at the bottom as cool-toned "pills" (in `#label-name` form, in the label's own colour). If a card has more than 3 labels, the rest are shown as a "+N" badge. Clicking a pill immediately filters by it -- every other card carrying that same label also shows up in the filtered view.

**Filtering with the header chip row**

A chip appears in the toolbar above the board for every existing label, in its own colour, with a count (how many cards match the label given the other currently active filters). Clicking a chip activates it, narrowing the board to cards carrying that label. Multiple chips can be selected at once -- they combine with OR logic (a card matching any of the selected labels shows up). The × icon on an active chip removes that filter; the "Clear filters" button empties all active label filters at once.

**How does it combine with other filters?**

The label filter combines with the project and assignee filters using AND logic: a visible card must match the project filter, the assignee filter, AND at least one active label filter (if any are active). In swimlane view, lanes are built from the already-filtered card set, so the two features work together seamlessly.

Your chosen label filters persist in the browser, so you don't have to re-select them every time you open the board.

### Quick filters and labels -- technical details

**Data model:**

Labels live in their own registry (`labels` table: `id`, `name`, `color`, `created_at`), linked to cards through a join table (`kanban_card_labels`: `card_id`, `label_id`, `created_at`). This lets the same label appear on many cards and be recoloured/renamed in one place. Deleting a card or a label drops the join rows transactionally, so no orphaned associations are left behind.

A label's colour is not free text: it must be one of the entries in the `KANBAN_LABEL_COLORS` configuration palette (validated server-side; an invalid or missing value falls back to the first palette colour). This keeps the colour assignment traceable to a single configurable source instead of a hardcoded mapping in the code.

**API endpoints:**

```
GET    /api/kanban/labels              -- list all labels
POST   /api/kanban/labels              -- create a label ({ name, color })
PUT    /api/kanban/labels/:id          -- rename/recolour a label
DELETE /api/kanban/labels/:id          -- delete a label (+ all its card associations)
GET    /api/kanban/:id/labels          -- a card's labels
POST   /api/kanban/:id/labels          -- attach a label to a card ({ labelId })
DELETE /api/kanban/:id/labels/:labelId -- detach a label from a card
```

The board list endpoint (`GET /api/kanban`) embeds each card's `labels` array using a single bulk JOIN query (not an N+1 per-card lookup), so the footer pills get everything they need in one round trip.

**Card editor (CRUD UI):**

The card detail view's "Labels" section shows attached labels as removable pills, a dropdown adds an existing label, and an inline form creates a new one (name + palette swatch picker). A newly created label is attached to the open card immediately.

**Label quick-filter chip row:**

The toolbar above the board, right-aligned next to the project filter, shows one pill per defined label (from `/api/kanban/labels`), tinted in the label's own colour. Clicking a chip activates it (filled colour + × icon); multiple active chips combine with OR semantics -- this is the same `kanbanLabelFilter` set that the card footer pills also drive, just a second entry point into it. Each chip also shows a count: how many cards would match that label under the currently active project/assignee filters -- independent of whether the chip itself is active, so the number stays meaningful either way.

**Label footer pills (on the card):**

Each card's footer shows up to 3 of its attached labels as cold-toned pills (`#label-name`, in the label's own colour), with a non-clickable "+N" badge for the rest. Clicking a pill toggles that label into the same active label filter the header chip row uses.

**Filter-combination semantics:**

All filter dimensions combine with AND:

```
visible = project filter AND assignee filter AND (label1 OR label2 OR ...)
```

An empty label filter (no active label selected) doesn't narrow anything -- every card matches that dimension. The swimlane grouping renders from the already-filtered card set, so the quick filter and the swimlane view work together automatically, with no extra integration code. The "Clear filters" link in the toolbar (shown only when at least one label filter is active) empties the set.

**Persistence:**

The label filter is stored in `localStorage` (key `marveen.kanbanLabelFilter`, as a JSON array), the same way the swimlane grouping choice is -- it survives a page reload in that browser.

**Configuration keys (`.env`):**

```
KANBAN_LABEL_COLORS=#3b82f6,#0ea5e9,#10b981,#14b8a6,#8b5cf6,#64748b  # selectable palette (cold tones)
```

Data flow: `src/config.ts` → `/api/marveen` (`kanbanLabels.colors` key) → `window._marveen.kanbanLabels` (frontend).

---

## Related documents

- [Ideas (Idea box)](ideas.md) — from ideas to kanban cards (with AI breakdown)
- [Agent fleet](agent-fleet.md) — assignee agents, delegation
- [Heartbeat autonomy](heartbeat-autonomy.md) — kanban audit autonomy level
