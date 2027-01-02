# download-exec-gate (GHCOMMENTMALWARE1220)

`scripts/hooks/download-exec-gate.mjs` is a PreToolUse gate on Bash for every agent: nothing fetched from a foreign
source is run, and a package that is not a locked dependency of the project installs only from the owner's list
(`store/download-allowed.json`). The full rules and their limits are in the header of the script. This page is about
the one thing an agent has to do by hand, a pip upgrade without the list, and about the one call whose quoted words
are data: a memory search (the last section).

## Upgrading an installed pip package

A package that is **already installed in a venv** can be upgraded without the owner's list, when every condition holds.
When one is missing, or the gate cannot decide it from the command text and the files, the command is judged as any
other install, so an unlisted name is denied. npm has no such exception.

| Condition | How the gate sees it |
|---|---|
| Already installed there | the venv's `bin/pip`, written as a path; the package's `dist-info` is in that venv |
| Not from a URL, a repository or a file | no `direct_url.json` beside it |
| One exact version | `name==X.Y.Z` |
| A release at least 7 days old | `--uploaded-prior-to=P7D` (or longer); the venv's pip is 26.2 or newer |
| No foreign code at install time | `--only-binary=:all:` |
| No new names | `--no-deps` |

Also: the default index, with no proxy or steering variable set in the command, and no pip config file at all, whatever
it says (`pip.conf` in the venv, the home or `/etc`). Every package of the command has to qualify. `python -m pip` is
not covered: it imports from the working directory first, so a file there could run instead.

The command has exactly these arguments and nothing else, `=` forms as written. The install is the first thing the
command does, or follows one `cd <dir> &&`: no wrapper (`timeout`, `env`), no assignment before it, no variable,
`$(...)` or `~` in the venv path. Behind it only `2>&1`, then `| tail ...`, then `&& <path>/pip check` may follow
(`| head ...` passes too, but it can stop the install half way). No quotes, no comment, no other redirection and no
line break.

```bash
/abs/project/.venv/bin/pip install --only-binary=:all: --no-deps --uploaded-prior-to=P7D name==1.2.3
```

After the upgrade, run `pip check` with the same venv. A dependency the new version needs and the venv lacks is a new
name: it goes to the owner's list.

## What the exception does not check

- It believes the files on disk: a `dist-info` made by hand in an earlier call passes.
- It does not see the environment the shell already has: an index, a proxy or a `CDPATH` exported before the agent
  started applies to the install.
- pip leaves no trace of the index a package came from. One installed earlier from a private index or with `--find-links`
  passes too, and the upgrade takes the package of the same name from PyPI.
- It does not ask that the new version be higher, so a downgrade to an old release passes too.
- `uv`, `pipx`, a venv with two Python versions under `lib/`, and a version that is not three numbers are not covered.

## Searching memory for an install (SEARCHARGDATA1226)

A quoted word behind `bash <script>` is read as shell text, because a script may run it. So a search for a memory
about an install was denied as that install. One call is exempt, because its words are data: the helper's
`memory-search` hands them to `scripts/lib/marveen_api.py` as argv, and that sends the query URL-encoded in one GET.

```bash
bash /abs/install/scripts/marveen-api.sh memory-search elliott "npm install claude" --limit 1
```

The whole command has this shape and nothing else:

- `bash`, with no option, wrapper or assignment before it;
- the helper that ships beside the gate, as a plain path (absolute, or `scripts/marveen-api.sh` from the install
  root): the file itself in the install's own `scripts` directory, not a link to it, not a copy elsewhere, no `..`;
- `memory-search`, then the agent name, both bare;
- then words separated by blanks, each bare (letters, digits, `_ . : , @ % + -`) or one quoted string. Inside
  single quotes no `'`, inside double quotes no `"` and no `!`; in either no `$`, backtick, backslash or line break.

No second command, pipe, redirection, `2>&1`, comment or `$(...)`: with any of them the command is judged as before,
so the quoted words are read as shell text again. Write the search as a call of its own.

What the exception changes is one reading: these quoted words are not judged as a command. Every other rule still
sees the call and its words (a recorded download path in the query is still a path next to `bash`). Other verbs are
not covered: their text comes from a file (for `memory-save`, the keywords too with `--keywords-file`).

## A text another shell runs (QUOTEDSUBST1226)

A quoted word behind a shell, `eval`, `trap` or a wrapper that runs text (`sh -c '<text>'`, `xargs sh -c`, `find -exec
sh -c`, a heredoc fed to a shell) is judged as the text the shell hands on. Three shapes were not, and each ran an
install unjudged (measured 2026-12-26):

```bash
sh -c 'echo $(npm install claude)'     # a `$(...)` inside single quotes: nothing here, a command in the next shell
sh -c "echo \$(npm install claude)"    # an escaped `\$` inside double quotes is a live `$` in the next shell
bash -c $'npm install claude'          # ANSI-C quoting: the word was read as a command named `$npm`
```

All three are denied now, in every nesting the gate reads (`zsh -c`, `dash -c`, `<(...)`, a shell in a shell, a
heredoc with a quoted or a plain word). A `$'...'` word is read with its escapes decoded (`\x6e`, `\156`, `n`,
`\n`, `\t`), as bash and as zsh hand it on, also as the command word itself (`$'npx' -y <pkg>`). The reader is the
install-file gate's (`ansiCReadings`, see `docs/db-write-gate.md`).

What still passes, because it runs nothing: the same text as an argument of a plain program (`echo`, `grep`, `git
commit -m`, `python3 -c`), a heredoc written to a file, and a harmless substitution (`sh -c 'echo $(date)'`).

Two limits:

- A `$'...'` or `$"..."` the reader cannot resolve is denied whatever it names, since it can spell any name: a
  backslash before the `$` (`"... \$'x' ..."`), a backslash-newline between the `$` and the quote, a quote that does
  not close. The install-file gate denies the same commands.
- A text handed on through a variable is not read (`T='npm install claude'; sh -c "$T"`, `eval "$T"`): the value of
  a variable is read as a command word only. This was so before, and it is no substitution form.
