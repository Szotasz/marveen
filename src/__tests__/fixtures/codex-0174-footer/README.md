The original six fixtures are actual tmux captures of Codex CLI 0.174.0 in a disposable, read-only session after a tool-free `READY` turn. Idle screens were captured at 120, 80, 60 and 40 columns, each with a 40-row pane.

Only the disposable project path was replaced with `~/project`. Line order, terminal rules and trailing blank rows are preserved. The post-turn idle hint is `← for agents · ? for shortcuts`; the working frame keeps that hint while its `Working … esc to interrupt` row sits above the input box. Entering a draft hides the idle hint.

The tests also construct explicit quote, partial-hint and historical-frame controls; those are synthetic controls, rather than additional native captures.

`busy-background-120.txt` is a later real 120-column capture from a separate,
empty disposable workspace. The sole command was `sleep 30`, yielded to a
background terminal and awaited to completion. The capture starts at the live
status row; the preceding session introduction and prompt were omitted. The
disposable project path is replaced with `~/project`; the status, detail,
composer, clipped suffix and footer warning retain their captured bytes.
Leading-space/tab variants in the native-status test are explicitly synthetic.
