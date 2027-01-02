# Package versions in the MCP catalog

`mcp-catalog.json` starts some MCP servers with `npx` or `uvx`. Each of those entries names **one exact version**.
Without it the launcher fetches whatever the registry serves that day, so a release nobody here has looked at starts
with the user's credentials. `src/__tests__/mcp-catalog-pins.test.ts` fails on an entry without an exact version, and on
one whose `verifiedNote` does not say that this version was pinned.

## Moving a pin

A pin that never moves keeps old bugs. Look at the pinned packages **before each release of Marveen**, and at once when
an advisory names one of them. One package per pull request, so a bad release is easy to take back.

1. **Find the candidate.** Read the version list with its dates, not only `latest`:

   ```bash
   npm view <package> time --json      # npm
   pip3 index versions <package>       # PyPI; dates: https://pypi.org/project/<package>/#history
   ```

2. **Take a release that is at least 7 days old**, the same age the [download gate](download-exec-gate.md) asks for. A
   hijacked release is usually found and withdrawn within days. A security fix may be younger; say so in the note.
3. **Look for known advisories** of that exact version: `https://github.com/advisories?query=<package>`.
4. **Check that it is still the same project:** `npm view <package>@<version> repository maintainers scripts deprecated`.
   The repository is the one in `infoUrl`, the maintainer has not changed, there is no new `preinstall`, `install` or
   `postinstall` script, and it is not deprecated.
5. **Read what changed** since the pinned version: the release notes, and the difference of the two published packages
   (`npm diff --diff=<package>@<old> --diff=<package>@<new>`). The package is what runs, not the repository.
6. **Start it once** and list its tools. A renamed or new tool can fall outside a gate or an envelope matcher that goes by
   tool name.
7. **Edit the entry:** the version in `args`, today's date in `verifiedAt`, and at the end of `verifiedNote` the
   sentence `a verzió X.Y.Z-re rögzítve` (or `-ra`; the test reads the last one), with what you saw in steps 2 to 6 and
   what you skipped.

Two packages have more to follow:

| Package | Also |
|---|---|
| `@piotr-agier/google-drive-mcp` | the calendar and sharing gate has a table made for one version: regenerate the tool fixture and follow the table in the same pull request |
| `@playwright/mcp` | `PLAYWRIGHT_MCP_PACKAGE` in `src/web/agent-browser.ts` is a separate pin, measured with the agents' own browsers. Move it on its own |

## When a package is no longer maintained

An archived repository or a deprecated package gets no fixes, so its pin has nowhere to move. Keep the pin, write it in
`verifiedNote`, and open an issue about a replacement. Do not change to another package in a version bump: it is another
author and another set of tools.

## What a pin does not do

- **It does not reach servers that are already installed.** The catalog is read at install time. A server added earlier
  keeps its old command until it is removed and installed again on the connectors page.
- **It does not pin the package's own dependencies.** The launcher resolves those at start, inside the ranges the package
  allows.
- **It does not cover `mcp-catalog.local.json`** or a server added by hand. Those are the owner's own entries.
- **It is not a review of the code.** The note says what was looked at, and nothing more.
