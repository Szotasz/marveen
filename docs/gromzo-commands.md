# Slash commands from Gromzo

The owner can type the dashboard's slash commands (`/status`, `/stop <reason>`, `/new`, ...) in Gromzo, in the owner
conversation of the main agent. They run without a model turn, as they do on Telegram.

## The way of a command

1. `marveen-mxd` recognises the line: a typed, one-line message of the verified owner, from a signed device, in the main
   agent's own owner conversation. It records the message, so one message runs at most once, also after a restart.
2. The dashboard waits on `dash.sock` (`command_wait`) with the names its registry knows. A word that is not among them
   goes to the agent as any message does.
3. `src/web/gromzo-commands.ts` runs the command through the registry (`src/web/commands.ts`, channel `gromzo`) and hands
   the text back (`command_reply`). mxd posts it into the same conversation, in the same thread.

`/stop` never waits for another command. The other writes run one after the other; reads run at once.

## Differences from Telegram

- `/topic` does not exist here, and an own command of the kind `prompt` answers that it is not available yet.
- A write typed more than 10 minutes ago does not run.
- A write the session is too busy for is queued as on Telegram; its outcome comes back into the same thread. The notice
  that a timed model choice ended still goes to the alert channel.
- When the dashboard cannot be reached, a command goes to the agent as a message. For `/stop` the owner is told that it
  did not run.

## Who can send one

There is no HTTP way: `POST /api/commands/dispatch` refuses the provider `gromzo` and every provider it does not know.
Every agent runs as the dashboard's own user, so before each call the dashboard checks that `dash.sock` and its folder
are not links, belong to another user, and that it cannot write into the folder itself. An mxd that runs as the
dashboard's user (a development setup) is therefore not asked, and `/status` says so in its `CSATORNA` block.

mxd gives commands only to a connection that signed in with the token beside the socket.
