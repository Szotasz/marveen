Actual tmux captures of Codex CLI 0.172.0 (npm `@openai/codex@0.172.0` with its
`linux-arm64` platform package), taken for issue #3490 in a disposable container
with no network, a made-up model name (`gpt-made-up`), a made-up key and no login.
No turn was ever submitted. The pane was 120 columns by 40 rows; the workspace was
`/work/agents/pilot`. No bubblewrap was on PATH, so Codex used the one it ships
with and shows a startup warning: that is the `⚠ 1 warning · f2 to view` part,
right-aligned on the idle hint row.

- `empty-120`: the composer as Codex draws it after start: `›` with the dim
  placeholder, the status row, the hint row. No rules around the composer.
- `typed-120`: `please summarise the report` typed into it (not submitted).
- `same-120`: the placeholder's own words typed into it (not submitted).

`*.txt` is `capture-pane -p`, `*.ansi.txt` is `capture-pane -e -p` of the same
screen. Typing hides the hint; only the warning stays on that row. Line order and
blank rows are preserved; nothing was replaced.
