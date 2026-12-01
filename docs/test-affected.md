# Affected tests during development

This opt-in command is for the inner development loop. The **FULL test suite
(`npm test`) is mandatory before an upstream PR**. Existing commands and CI are
unchanged. A selected green run is never release or review acceptance.

```sh
npm run test:affected -- --base HEAD
npm run test:affected -- --base origin/develop --list
npm run test:affected -- --related src/example.ts scripts/example.sh
```

The default base is `HEAD`. Base mode includes committed changes since the merge
base of the given ref and HEAD, plus staged, unstaged and untracked files. Both
sides of renames and deleted paths participate. Related mode accepts explicit
files or directories instead, independently of Git changes. `--list` prints the
selection without executing tests. Invalid refs, failed discovery and malformed
Vitest output fail visibly. An empty selection runs nothing, never the full suite.

Each selected file prints its reasons: Vitest's import `graph`, generated `script`
path dependencies, or `changed-test`. Reasons are combined and files deduplicated.
The local installed Vitest runs selected files once with one worker, retaining the
repository configuration, setup gates, retries and failures. No packages are
downloaded. Unrecognized options are rejected rather than altering the selection.
Vitest's native path filters match substrings case-insensitively, so a colliding
test filename can also run. The printed selection counts file filters; the final
Vitest report is the executed-test denominator.
Git/discovery subprocesses have a 180-second deadline; the selected test run has
a 30-minute deadline. A timed-out step fails, and a timed-out test run returns 124.

Vitest 4 base selection uses `vitest list --changed=<commit> --filesOnly --json`.
For explicit related paths the command uses the public `vitest/node` API to list
the same relevant specifications: `vitest related` would execute them immediately,
while `vitest list --related` is unsupported in the installed version.

The script supplement is regenerated from current Vitest candidate sources on
every invocation, with no manually enumerated table or stored map. It recognizes
literal paths, joined segments, templates and directory enumeration below
`scripts/`. Exact paths respect boundaries, including deleted files. Local
script-to-script references can reach caller tests. Python sibling `import` and
`from ... import` statements also contribute local module and package edges.
Spawned JS/TS scripts' local imports and re-exports are followed into `src/` and
through their local dependencies, including `.js` specifiers backed by `.ts`
source. Reachable modules are visited once; import cycles terminate. Local
source traversal excludes hidden/dependency directories and symlinks.
Ambiguous references use
`scripts/**`; an unmapped executable script conservatively selects script-related
tests. A changed `src/` module participates in this supplement when it reaches a
spawned script; unrelated source changes do not trigger the scripts fallback.
Deleted directly referenced module paths still participate. These reasons can
select extra tests, including the generic shell suite
runner. Selection is an aid to iteration, not a completeness guarantee.

Computed paths, external files, dynamic imports, data/fixture changes and indirect
dependencies can remain invisible. Changes to the selector itself deserve its
focused author tests. The independent repository census checks every candidate
whose source mentions `scripts/` or a quoted `scripts` segment, and deliberately
omitting the known dynamic runner must fail the same coverage invariant. Historical
counts are research observations, not a hard-coded denominator.

Install dependencies first with the ordinary repository workflow. For the final
upstream gate run `npm test` in the normal permitted full-suite window; affected
selection never waives that gate.
