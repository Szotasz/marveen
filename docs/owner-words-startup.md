# Owner words for channel messages

The optional owner-words plugin gives an owner's private Telegram messages that arrive during a turn back as a user prompt after that turn. It leaves the original delivery in place. With the default empty owner setting, it is inactive.

To enable it, copy `plugins/owner-words` to `${HOME}/.config/marveen/owner-words`, then set the copy's `ownerId` default in `.claude-plugin/plugin.json` to the owner's Telegram user ID. Keep that private copy out of version control. The default source manifest must remain empty. For a different installation location, set `OWNER_WORDS_PLUGIN_DIR` in the environment inherited by the main session. Restart through the usual main-session launcher after configuring it. To disable it, empty `ownerId` or remove the private copy and restart the main session.

The launch helper preserves other configured plugin directories. Before a new main session or its watchdog or dashboard respawn starts, it moves matching session-local owner-words copies to a dated backup outside the session plugin directory. If validation or the move fails, the durable copy is skipped. A five-second timeout keeps the helper from blocking the session startup. A legacy main process that survives the session replacement is outside this helper's control and could still cause duplicate submissions.

Known limitations: the stuck-modal guard's restart path does not load this plugin (N1). A symlinked installation may be skipped without a visible message (N2). A simulated dispatcher test loads both plugin implementations in both orders and checks busy and idle messages, the reaction, and replay counts; it does not measure a real Claude session.
