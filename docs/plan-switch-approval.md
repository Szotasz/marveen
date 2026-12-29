# Moving sub-agents to another Claude plan through an approval

The main agent can ask that sub-agents move to another registered Claude plan; only the owner's approval moves them. Off
by default: `PLAN_SWITCH_VIA_APPROVAL=on` (switching it on needs the owner's dashboard session). The `claudePlan` field
of `PUT /api/agents/:name` stays the owner's: this path does not open it.

## The request

`POST /api/plan-switch-requests` with the requester's name in `X-Agent-Id`. A sub-agent's own token is refused (403).
From a shell: `scripts/marveen-api.sh plan-switch-request <agent> <request-json-file>`.

```json
{
  "switches": [
    { "agent": "worker-a", "plan": "plan-two" },
    { "agent": "worker-b", "plan": "plan-two" }
  ],
  "reason": "The current plan is near its weekly limit."
}
```

- 1 to 20 sub-agents, each once. An unknown field is refused. The main agent's own plan is not switched this way.
- Every agent must exist and every plan must be registered and open to channels. A plan the agent is on already is
  refused, and so is a token plan the agent could not start with.
- `reason` is one line, at most 300 characters, with no web address.
- At most three open requests per requester and twenty in all (429 above that). The same request while it is open answers
  200 with the open one's id.

The answer is `201 { approvalId, contentHash }`. The server records each agent's current plan, stores the canonical
request in `plan_switch_specs` (a security table agents cannot write), and opens a `plan_switch` approval bound to its
sha256. The request lives for 24 hours.

## What the owner sees

The server renders the text from its own data: each agent, the label and id of its current and its new plan, that a
restart follows, and the check code (the first 8 characters of the hash). The requester's name and reason are shown too,
marked as not verified. No token, vault reference or config directory is in the request, the text or an answer.

## The decision

As for `agent_create` ([agent-create-approval.md](agent-create-approval.md)): only through the decision core, against the
hash the owner was shown.

- On the dashboard with the owner's session. The shared token and a sub-agent's token get 403.
- By a reply to the Slack request, or in the Gromzo app, where these are set up. The Teams card and the Telegram approval
  bot do not carry this category; the owner decides on the dashboard.

## The switch

After the approval the server consumes it once, and in the same transaction checks the stored request again: its hash,
the switch, that every agent exists and is still on the recorded plan, and that the new plan is still registered under
the same label. One difference refuses the whole request, and the dashboard's answer is 409 with the reason.

Then the agents go one by one through the plan rotation's own code (`rotatePlan`), which compares the agent's plan once
more, writes `claudePlan` and restarts the agent. The automatic rotation (`CLAUDE_ROTATION_ENABLED`) need not be on.

- A busy agent is handled as the rotation does: it is looked at again on the rotation's tick
  (`CLAUDE_ROTATION_CHECK_EVERY_MIN`), at most 3 times, then it is switched and restarted anyway. An agent on a spent plan
  is not waited for. The others do not wait for a busy one.
- An agent stopped on purpose gets the plan but is not started. An agent on a host that cannot be reached is left alone.
- One agent's failure does not stop the others. The main agent gets one message with each agent's result.
- If the dashboard restarts meanwhile, the rest is not run: the main agent is told what was done, and a new request is
  needed.

## Limits

- `POST /api/claude-plans/rotate` is a separate, older route: with the automatic rotation on it takes the shared token and
  switches a plan without an approval. This feature neither uses nor changes that route.
- With the automatic rotation on, a tick may later move an agent away from the approved plan.
