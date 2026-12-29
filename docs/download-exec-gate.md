# download-exec-gate (GHCOMMENTMALWARE1220)

`scripts/hooks/download-exec-gate.mjs` is a PreToolUse gate on Bash for every agent: nothing fetched from a foreign
source is run, and a package that is not a locked dependency of the project installs only from the owner's list
(`store/download-allowed.json`). The full rules and their limits are in the header of the script. This page is about
the one thing an agent has to do by hand: a pip upgrade without the list.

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
