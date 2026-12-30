# Moving sub-agents to another Claude plan through an approval

The main agent can ask that sub-agents move to another registered Claude plan; only the owner's approval moves them. Off
by default: `PLAN_SWITCH_VIA_APPROVAL=on` (switching it on needs the owner's dashboard session). The `claudePlan` field
of `PUT /api/agents/:name` stays the owner's: this path does not open it.

## The request

`POST /api/plan-switch-requests` with the requester's name in `X-Agent-Id`. A sub-agent's own token is refused (403). On
the shared token the name is self-declared and nothing checks it: whoever holds that token can file under any registered
agent's name. What protects the agents is the owner's decision, not the name.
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
  refused.
- An agent that could not run on the plan is refused (409) with the reason:
  - the plan would have no effect: a remote agent, a Codex agent, a custom provider, a model that is not Claude, an agent
    on an API key (`authMode=api`);
  - the agent would not start with the plan set: one with its own token file (`oauthTokenFile`), or a token plan it cannot
    take.
- `reason` is one line, at most 300 characters, with no web address.
- At most three open requests in all, whoever filed them (429 above that). The same request while it is open answers 200
  with the open one's id.

The answer is `201 { approvalId, contentHash }`. The server records each agent's current plan and a fingerprint of the
login behind the new plan, stores the canonical request in `plan_switch_specs` (a security table agents cannot write), and
opens a `plan_switch` approval bound to its sha256. The request lives for 24 hours.

The fingerprint is a sha256 of the plan's config directory, or of its vault reference and the time that secret was last
written.

## What the owner sees

The server renders the text from its own data: each agent, the label and id of its current and its new plan, that a
restart follows, which changes stop the switch and that the signed-in account is not checked, and the check code (the
first 8 characters of the hash). The requester's name and reason are shown too, marked as not verified. No token, vault reference or config directory is in the request, the text or an answer.

## The decision

As for `agent_create` ([agent-create-approval.md](agent-create-approval.md)): only through the decision core, against the
hash the owner was shown.

- On the dashboard with the owner's session. The shared token and a sub-agent's token get 403.
- By a reply to the Slack request, or in the Gromzo app, where these are set up. The Teams card and the Telegram approval
  bot do not carry this category; the owner decides on the dashboard.

## The switch

After the approval the server consumes it once, and in the same transaction checks the stored request again: its hash,
the switch, that the fleet is not frozen, that every agent exists, is still on the recorded plan and can run on the new
one, and that the new plan is still registered under the same label (`target_plan_changed`) with the same login
(`target_login_changed`). One difference refuses the whole request, and the dashboard's answer is 409 with the reason. If
the check itself fails on an error, the answer is 500. In both cases no agent is switched, the request does not run later,
and a new one is needed. (If the database cannot store that closure either, the request may still run at the next dashboard
start; the message to the main agent says so.)

Then the agents go one by one through the plan rotation's own code (`rotatePlan`), which compares the agent's plan once
more, writes `claudePlan` and restarts the agent. The automatic rotation (`CLAUDE_ROTATION_ENABLED`) need not be on.

- A busy agent is handled as the rotation does: it is looked at again on the rotation's tick
  (`CLAUDE_ROTATION_CHECK_EVERY_MIN`), at most 3 times, then it is switched and restarted anyway. An agent on a spent plan
  is not waited for. The others do not wait for a busy one.
- Right before each agent the switch, the freeze, the new plan and whether the agent can run on it are checked again. So
  setting `PLAN_SWITCH_VIA_APPROVAL` to off, or freezing the fleet, also stops the agents still waited for.
- An agent stopped on purpose gets the plan but is not started.
- One agent's failure does not stop the others. The main agent gets one message with each agent's result.
  A failed rotation is a fixed code in that message and in the stored result (`rotate_refused`, `rotate_not_found`,
  `rotate_conflict`, `rotate_restart_failed`, `rotate_not_confirmed`, `rotate_failed`), and so is a caught error
  (`switch_error`). The raw error text is only in the dashboard's log.
- If the dashboard restarts meanwhile, the rest is not run: the main agent is told what was done, and a new request is
  needed.

## Limits

- This approval is not the only way to move an agent: the automatic plan rotation is a separate, older path that does
  not ask for it. This feature does not change that path.
- A config directory that exists but holds no login is not noticed: the agent then waits at the login screen.
- With the automatic rotation on, a tick may later move an agent away from the approved plan.
- The login check knows the plan's config directory and its vault secret, not the account behind them: another account
  logged in inside the same config directory is not noticed. A new label on the vault secret counts as a change.
- A restart that has already begun is not stopped by a freeze or by the setting.
