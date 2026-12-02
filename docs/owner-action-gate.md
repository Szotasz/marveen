# owner-action-gate: PreToolUse hook (OWNERSTEP1202)

## Problem

Agents kept asking the owner to click, open, log in, turn on, type in or paste things the agent could have done
itself, through an open browser tab, a vault login, an API or a file. Each such step costs the owner time, and a
rule written only in CLAUDE.md did not hold in every session.

## What the hook does

`scripts/hooks/owner-action-gate.py` runs before every channel reply and message edit (Telegram, Slack, Discord). It
blocks the call (exit 2) when the text gives the owner a UI step, unless the text carries both markers:

```
CSAK NÁLAD: <why only the owner can do it>                 (English install: ONLY YOU: <reason>)
ENGEDÉLY-JAVASLAT: <what permission would let the agent do it next time>    (own line; PERMISSION PROPOSAL:)
```

Owner-only steps are a password, a two-step code, a payment, a legal statement, or a button that needs a real click.
The proposal names the access that would make the step the agent's next time: a vault entry, delegated access, or an
autonomy category.

The block message names the sentences it found and tells the agent to try the step itself first.

## What counts as a step

- Hungarian: the imperative of a closed verb list, in the informal and the formal form: kattints, nyisd meg,
  lépj be, jelentkezz be, kapcsold be/ki, írd be, másold be, illeszd be, töltsd le/fel, telepítsd, futtasd,
  nyomd meg, engedélyezd, állítsd be, frissítsd, indítsd újra, jelöld be, jelöld ...-ra/-re, kösd össze,
  csatlakoztasd, add hozzá, menj a ... It also counts "kell" plus the second person of the same verbs ("be kell
  lépned", "rá kell kattintanod", "össze kell kötnöd").
- English: one of the same verbs at the start of a sentence (after a bullet, a number, "please", "then", "now"), or
  after "you need to", "you have to", "you must", "you should" or "please" anywhere in the sentence.

## What does not count (each case has a test)

- A question: the sentence ends in a question mark ("Megnyissam?", "Should I enable it?").
- A report or a plan: the verbs are matched only in imperative form, so "megnyitottam" or "belépek" never count.
- A quotation: a fenced code block, an inline code span, a `> ` quote line, text in quotation marks, and URLs are
  removed before the check.
- A prohibition or a negation: "ne kapcsold ki", "nem kell kimásolnod", "don't click".
- Someone else: "ki kapcsolja be", "ő írja be", "Anna írja be", "hogy a határidőt írja be". The formal imperative
  and the third person look the same, so a formal form after "hogy" or after a capitalised name does not count.
- A description: "megmondom, hova kattints", "mit kattints".
- Decisions and information requests: "döntsd el", "válaszd ki", "add meg", "hagyd jóvá", "approve" and "choose" are
  not on the list. They belong to the owner, and the approval flows ask for them.
- Answer buttons: a button label is the owner's answer, not a step, so it is not read.

## Failure direction

Only a step the gate found blocks (its own exit 2). Everything else lets the reply through. The owner channel is the
owner's only view of the fleet, and the gate's own failure must never silence it:
- an internal error: exit 0, and one line in `store/hook-errors.log`;
- a load error (a syntax error, a missing import): Python exits 1, which Claude Code treats as a non-blocking error;
- a missing script: the `[ -f ]` guard in the command exits 0, because python3 itself would exit 2 and read as a
  block;
- a timeout: Claude Code's own hook timeout, not a wrapper that turns it into a block.

That is why the command is a plain `bash -c '[ -f <gate> ] && exec python3 -I -S <gate>; exit 0'`, both in
`.claude/settings.json` and in `ownerActionGateCommand()`, and not the fail-closed wrapper of the other gates.

The gate also runs as an install-local copy one level under the install root (the install-local extras of
`docs/config-reference.md`) until the shipped one arrives. From there it still finds `scripts/hooks/hook_errlog.py`
and the install's `.lang`.

## Measured on real traffic

Before the PR, the gate's decision ran offline over the last 7 days of real channel replies on one install (main
agent and sub-agents). It blocked 76 of 753 replies; after review 6390 extended the verb list, 78 of 762 (the same 7 days, a few hours
later). Almost all were real UI steps handed to the owner ("Nyisd meg a
Terminált", "Kattints a fiókra", "Lépj be a dashboardra"). Three were debatable:
- a draft text for an end customer that was not quoted;
- two notes on why the owner had to press a button that only the owner can press.

Each of these passes once it is quoted or marked.

## Known limits

- The check is a word list, not grammar. A step phrased as a suggestion ("rákattinthatsz", "you could open") or with
  a verb outside the list passes.
- A draft written for a third party (a customer how-to) counts as a step unless it is quoted or in a code block.
- The markers are trusted as written: the hook checks that a reason and a proposal are there, not that they are
  true.
- The markers cover the whole message: once one step is marked, any other step in the same message passes as well.
- One flagged sentence blocks the whole message, however long it is.

## Wiring

- Main agent: `.claude/settings.json`, one PreToolUse group for the six tools (reply and edit_message on the three
  channels).
- Sub-agents: `injectOwnerActionGate` in `src/web/agent-scaffold.ts` at scaffold time, and `ensureOwnerActionGate`
  in the boot loop for agents scaffolded before the gate existed.
- The hook is locked in `hook_switches.DEFAULT_NON_DISABLEABLE`, so `MARVEEN_DISABLED_HOOKS` cannot switch it off.
