# Claude plans: a plan's own usage cap

Code: `PLANUSAGECAP1213`. Field: `usageCapPercent` on a plan in `store/claude-plans.json`.

## What it does

By default the plan rotation uses one shared threshold for every plan: 90% (`ROTATION_GATE` in
`src/claude-plan-rotation.ts`, both the 5-hour and the weekly window). An agent is moved off its plan at 90%, and a
plan whose weekly window is at 90% or more is never picked as a target.

A plan can now have its own cap, a whole number from 1 to 100. It replaces the shared threshold for that plan, on both
windows:

- the agent on the plan is moved off when either window reaches the cap;
- the plan is not a rotation target while either window is at or above the cap;
- its headroom (used to rank targets) counts only up to the cap, so a plan capped at 50% with 40% used has 10 points
  left, not 60;
- the "near a limit" zone (when idle plans get probed, and what counts as enough headroom) moves down with the cap,
  the same distance below it as the shared zone is below 90%, never above the shared zone.

A plan without a cap behaves exactly as before. A cap above 90 lets the plan run past the shared 90%.

Typical use: a colleague's personal subscription the fleet may borrow only partly, for example up to 50%.

## Where to set it

Settings > Claude plans: the edit form of a plan has a "Usage cap (%)" field. Empty means no own cap (the shared 90%).
A plan added with the login flow gets its cap with the edit after saving. A capped plan shows a "Cap: N%" badge on its
card.

API: `PUT /api/claude-plans/<id>` with `usageCapPercent` (owner session, like every plan write):

- a whole number 1..100 sets it;
- `null` or `""` removes it;
- leaving the field out keeps the stored value;
- anything else is a 400, nothing is written.

`POST /api/claude-plans` takes the same field. On read, an invalid stored value is dropped (the shared 90% applies) and
the plan stays usable.

## Limits

- The cap is a percentage because the usage measurement (live probe, usage-collect) reports percentages.
- One number covers both windows; there is no separate 5-hour and weekly cap.
- The cap only steers the rotation (main agent and sub-agents on token plans). It does not stop an agent that runs on
  a plan with rotation switched off (`CLAUDE_ROTATION_ENABLED`), and it does not change the quota notice
  (`QUOTA_NOTICE_PCT`, see [quota-notice.md](quota-notice.md)).
