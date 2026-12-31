# External CLAUDE.md import dialog, real captures

`tmux capture-pane -p` of a live Claude Code 2.1.354 at 80x24 (the size of a
fleet agent pane), each started in a throwaway project with its own empty config
directory. Unedited; the paths are the throwaway ones.

| File | What the project's CLAUDE.md imported |
| --- | --- |
| `single-80x24.txt` | one whole-line `@/absolute/path` |
| `relative-inline-home-80x24.txt` | one whole-line absolute, two relative ones inside a sentence, one `~/` |
| `nested-80x24.txt` | one file, which itself imports a `.txt` file |
| `shortened-path-80x24.txt` | one path too long for the pane (shown with `…`) |
| `more-than-six-80x24.txt` | fourteen files (six shown, then `… +8 imports not shown.`) |
