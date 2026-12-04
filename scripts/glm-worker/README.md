# Portable Python coding worker

A standard-library-only worker that runs one bounded coding-agent attempt on a **fixed commit**
of a git repository inside a bubblewrap sandbox, checks the result, and produces a reviewable
patch. Everything it needs is in this directory. Nothing runs in the background and no model is
contacted except through the one fixed provider endpoint.

```
git commit ──export──▶ original tree ──copy──▶ agent sandbox ──contain──▶ agent tree ──patch──▶ eval sandbox
   (base SHA)          outgoing/tree                              work/                     (checks)        eval/
                                                                     │
                                              exit 5 / exit 6 ──continue once──▶ child run (same base, same policy)
```

## Prerequisites

- **Linux** with kernel namespaces that bubblewrap can use unprivileged (or a setuid `bwrap`).
- **bubblewrap** (`bwrap` on `PATH`). The first run of a process probes the real launcher; a host
  where the namespace cannot be created is refused as a setup error.
- **Git** (`git` on `PATH`). Only plumbing is used (`ls-tree`, `cat-file`, `apply`).
- **Python 3.9+** for the worker itself (developed and tested with 3.14), plus whatever the
  check command needs.
- **Claude CLI** reachable inside the sandbox: `/usr/bin/claude` (or `/usr/local/bin/claude`).
  `/usr/bin/claude` may resolve anywhere; the launcher binds its real path when it lives outside `/usr`.

`sandbox.sh` and `agent-in-sandbox.sh` are the fixed launchers; this worker calls them as they are.

## Provisioning the key (no values shown or stored here)

The worker reads the Z.ai key from one place you name explicitly, and only when a run or a
continuation is about to execute. It never discovers, rotates, logs or writes a key, and it never
accepts a key value on the command line.

A private file:

```sh
install -d -m 0700 "$HOME/.local/state/marveen"
( umask 077 && cat > "$HOME/.local/state/marveen/zai.key" )   # paste the key, press Enter, then Ctrl-D
chmod 0600 "$HOME/.local/state/marveen/zai.key"
```

Requirements: a regular file owned by your user with mode exactly `0600`, reached through no
symlink (in the file name or in any parent directory), holding one token of 16–512 visible ASCII
characters. Anything else is a setup error whose message names neither the path nor the content.

An open descriptor, for a key that should not touch a managed file:

```sh
glm_worker.py run ... --key-fd 3 3< "$HOME/.local/state/marveen/zai.key"
some-secret-tool print 3>&1 | glm_worker.py run ... --key-fd 0
```

A descriptor may hold a regular file (same mode and owner rules) or a pipe or socket; a pipe must
deliver the key and close within 30 seconds. `GLM_WORKER_KEY_FILE` / `GLM_WORKER_KEY_FD` are the
environment equivalents of the two options. Exactly one source may be configured, and only for
`run` and `continue`; `status` and `accept` have no key options and never read a key.

## Usage

From the repository root, invoke `python3 scripts/glm-worker/glm_worker.py`. The commands
below abbreviate that invocation as `glm_worker.py`; no service or global command is installed.

```
glm_worker.py run --repo REPO --base SHA (--task TEXT | --task-file FILE) --reason TEXT
                 --include PATH [--include PATH ...] [--protect PATH ...] --test-cmd CMD
                 (--key-file FILE | --key-fd N) [--agent ID] [--data-dir DIR]
                 [--model NAME] [--budget-min MIN] [--test-timeout-min MIN]
glm_worker.py status  RUN_ID [--agent ID]
glm_worker.py accept  RUN_ID {y,n} [--note TEXT] [--agent ID]
glm_worker.py continue RUN_ID --reason TEXT (--key-file FILE | --key-fd N) [--agent ID]
```

`run`:

```sh
glm_worker.py run --repo ~/src/app --base 3f1c9e2ab7d4c60a5b8e1f0d9c7b2a4e6f8d1c30 \
  --task "Make the cache respect its TTL and add a check for it." \
  --include src --include tests --protect tests/conftest.py \
  --test-cmd "python3 -m pytest tests -q" --reason "issue 4121" \
  --agent writer --key-fd 3 3< "$HOME/.local/state/marveen/zai.key"
```

`status`:

```sh
glm_worker.py status 20260102T093000Z-6a1f0c9d3e7b2a48 --agent writer
```

`continue` (once, after exit 5 or 6):

```sh
glm_worker.py continue 20260102T093000Z-6a1f0c9d3e7b2a48 --reason "fix the remaining check" \
  --agent writer --key-file "$HOME/.local/state/marveen/zai.key"
```

`accept` (the final human decision after reviewing `patch.diff`):

```sh
glm_worker.py accept 20260102T094100Z-b2d4f6a8c0e2a4c6 --agent writer y --note "reviewed: cache TTL only"
```

Each command prints one JSON document on stdout and one safe line on stderr when it fails
(never a credential, never the text of an unexpected exception).

- `--base` is the **full SHA** of the original commit. The worker exports that commit with git
  plumbing; the working copy, the index, hooks and configuration are never read.
- `--include` lists the paths the agent may read and change (default: the whole tracked tree). A
  root `package.json` that sits above an included path is exported with it.
- `--protect` lists paths that must not change. They are bound to the original commit.
- `--test-cmd` is required; the worker never skips the checks. It runs in the patched tree, in a
  sandbox with no key and no network. A command that contains an absolute path, `..`, `$`, a
  backtick or `~` still runs but is not repeated to the model.
- `--node-modules` is **not supported** in this version. The option is accepted only to answer
  with a clear refusal (exit 2, before a run exists): no external dependency directory is
  mounted, read or copied. See "Node and external dependencies" below.
- `--data-dir` (or `GLM_WORKER_DATA_DIR`, else `$XDG_STATE_HOME/marveen/glm-worker`, else
  `~/.local/state/marveen/glm-worker`). Missing directories are created with mode `0700`.
- `--model` (default `glm-5.4`), `--budget-min` (default 30, the agent's wall-clock limit) and
  `--test-timeout-min` (default 10). They are part of the policy fingerprint and cannot be changed
  on continuation. `--provider` accepts only `zai`.

### Node and external dependencies

This version runs **self-contained tasks only**. The sandbox holds the exported tree of the
original commit and nothing else from the host: an existing `node_modules`, or any other
external dependency directory, is never mounted, scanned or copied into it.

- `--node-modules` is refused for every value, and the same request through the Python API
  (`Worker.run(..., node_modules=...)`) is refused the same way: exit 2, before a run directory,
  a credential read or a process exists. There is no override, and the checks never get a
  dependency directory either.
- A task that needs installed dependencies cannot run on this worker yet.

Node and dependency support needs a later, separate change: dependencies would have to enter the
sandbox as a sanitized snapshot that passes the same path and secret-shape gate as the exported
tree. Mounting a caller-supplied directory is not an acceptable substitute.

### Who owns a run

The `owner` of a run is an agent id. Outside the framework it must be given explicitly with
`--agent`. Inside a session of the framework it is attributed by `MARVEEN_AGENT_ID` and, when the
real adapter `scripts/hooks/ledger_lib.py` recognizes the session configuration, by
`agent_id_from_payload({'transcript_path': CLAUDE_CONFIG_DIR, 'cwd': cwd})`. Every source that is
present must agree; a disagreement is refused. A missing or failing adapter attributes nothing.

**Honest limitation:** the agent id is a label, not an authentication boundary. All runs of an OS
user share one private directory, and any process of that user can read or rewrite run records,
seals and the key file. The sandbox isolates the agent from the host; it does not isolate runs
from each other. Use separate OS users when runs must be kept apart.

## Provider interface

`worker_provider.py` is the only place that knows where the model is reached:

| Member | Meaning |
| --- | --- |
| `KeySource(path=...)` / `KeySource(fd=...)` | caller configuration: where a key will be read from; holds no key material |
| `Provider.name`, `Provider.upstream` | the provider's name and its one allowed `(host, port)` |
| `Provider.key()` | reads and validates the key; called only by the executor when a run is about to start |
| `ZaiProvider` | `name='zai'`, `upstream=('api.z.ai', 443)`; any other upstream is refused at construction |
| `provider_for(name, source)` | returns the named provider; there is no fallback to another one |

Inside the sandbox the protected launcher points the Claude CLI at Z.ai's Anthropic-compatible
endpoint. All agent traffic goes through `core.Egress`, which connects to `api.z.ai:443` and
refuses everything else. Before the sandbox starts, the executor refuses the run when the exact
configured key occurs in the task, the prompt or the exported tree, even if it matches no generic
secret pattern. Such a refusal removes the run's input copies and sealed metadata before
recording exit 4, so the rejected key is not retained in them.

## Exits

| Exit | Outcome | Meaning | May be continued |
| --- | --- | --- | --- |
| 0 | `green` | the patch applied to a fresh copy of the original tree and the checks passed | no |
| 2 | `setup-error` | Linux, bwrap, Git or the Claude CLI unavailable; no check command; repository or commit unusable; credential missing or invalid; unexpected failure | no |
| 3 | `rejected` | agent output broke the policy (protected path, outside `--include`, symlink, binary, `.env`, credential-like name, over the cap) or its patch does not reproduce the tree | no |
| 4 | `gate-refused` | a secret shape or the configured key was found in content about to leave, or in agent output | no |
| 5 | `checks-failed` | the checks ran and did not pass; the patch is kept | yes, once |
| 6 | `stopped` | the agent stopped, failed, changed nothing or returned no usable result; its work is retained | yes, once |
| 7 | `busy` | all slots of this owner or of the installation are held; nothing was created or consumed | – |

The CLI exits with the run's status for `run` and `continue`, with `0` for `status` and `accept`,
with the refusal's status for a refused continuation (`3`), `7` for busy and `2` for an invalid
request.

## Original base, protected paths and the one continuation

- **Original base.** The run exports the selected tracked files of the full commit SHA into
  `outgoing/tree`. That tree is the pristine original: the patch is always
  `outgoing/tree → work`, for the original run and for its continuation alike. A child records the
  parent's id and the **original** `base_sha`; the mutable checkout is never consulted again.
- **Protected paths.** Their hashes are sealed with the original manifest. An agent change to one
  is rejected (exit 3); a retained change to one blocks continuation. Editing the protected test in
  your working copy does not change what the continuation or the checks use.
- **Seals.** `request.json` holds the task, the canonical policy and its fingerprint, the base SHA,
  the owner, the original manifest and the protected digest. `seal.json` seals each of these
  independently; all of them are verified before a continuation is admitted.
- **One continuation.** A completed same-owner original run with exit 5 or 6 and no final decision
  may be continued exactly once. The claim is an atomic directory outside the run and is never
  removed, even when the child fails. A child cannot be continued. The admission is serialized with
  `accept` under the same per-run lock, so a decision cannot slip into the gap; a busy installation
  refuses a continuation without consuming it.
- **Cost boundary.** A continuation is exactly one more agent run with the original policy and the
  original budget. An original request therefore costs at most two agent runs, at most twice
  `--budget-min` of agent time. There is no automatic retry.
- **What the child receives.** A verified copy of the pristine original tree and a verified copy
  of the retained work (the parent's whole tree, re-inspected and gated: no secret, symlink,
  binary, `.env` or out-of-policy file is silently dropped), the original task, and a short
  structured note: after exit 5, the check exit code, counts and the number of changed files; after
  exit 6, one fixed sentence. It never receives a raw log or a local path. Its cumulative patch is
  against the original base, so the parent's early edit and the child's later fix are both kept.

## Human patch review

The worker never applies anything to your repository. After exit 0 or 5 the run directory holds
`patch.diff`, the complete change against the original commit, already proven to apply cleanly to a
fresh copy of that commit. Review it, then record the decision:

```sh
less "$HOME/.local/state/marveen/glm-worker/runs/<RUN_ID>/patch.diff"
glm_worker.py accept <RUN_ID> y --note "reviewed"     # or n
```

`y` requires a patch in the run (exit 0 or 5); accepting a patch whose checks failed is your call,
the record keeps the exit status. The decision is append-only, lives outside the immutable request
and is final: it blocks any continuation. Apply the patch yourself if you accept it.

## Isolation and limits

- **Agent sandbox.** Only the agent's `work/` directory is bound (read-write) into the namespace:
  no host repository, no data directory, no home, no host environment. Network is a unix socket to
  the egress proxy. The key enters as an open descriptor bound at `/run/zai-token`, never on argv.
- **Evaluator sandbox.** The patched tree in `eval/`, with neither key nor proxy socket.
- **Process limits.** Agent and checks are bounded in time; on expiry the whole owned process group
  is killed before anything else happens.
- **Containment first.** After the agent ends, and before any output is read, `core.contain` scans
  the tree and the logs for the exact key and redacts it. A leaked key fails the run (exit 4).
- **Logs.** `agent.jsonl` is capped at 8 MiB and `agent.err` at 256 KiB (head, then tail); `test.log`
  at 1 MiB. Raw logs stay in the run directory and are never sent to the model.
- **Interpreter caches.** `__pycache__/*.pyc` written by the agent are counted as local transients
  and never exported.
- **Concurrency.** One run per owner and four per installation, held by `flock` (released by a
  crash). An installation may relax this with a private `limits.json`
  (`{"per_owner": 2, "fleet": 8}`) in its data directory.
- **Trees.** 5,000,000 bytes per file, 100,000,000 per tree, 8 MiB per patch.

## Run directory

```
runs/<RUN_ID>/request.json   immutable request, policy fingerprints, original manifest
              seal.json      independent digests verified before continuation
              status.json    state, exit, outcome (terminal once state is done)
              result.json    the document printed by run / continue
              outgoing/tree  pristine original tree (never modified afterwards)
              work/          the agent's tree, contained after the run
              eval/          fresh original tree + patch, where the checks ran
              patch.diff     cumulative change against the original base
              agent.jsonl agent.err test.log test.err
              decisions.jsonl  final decision, append-only
continuations/<RUN_ID>/   the single claim of a continued run, with the child's id
```

The run directory tree is `0700`; files the worker writes itself are `0600` and are written
without following symlinks. A run directory is byte-for-byte and mode-for-mode untouched by a
continuation of that run. A process that is killed leaves its run in a non-terminal state; such a
run is never continued.

## Layout

| File | Role |
| --- | --- |
| `glm_worker.py` | CLI (`run`, `status`, `accept`, `continue`); re-exports `Worker` |
| `worker_run.py` | `Worker(data_dir, owner, credential=None)`: `run`, `continue_run`, `status`, `accept` |
| `worker_exec.py` | Linux + bwrap preflight, the sandboxed agent, the evaluator |
| `worker_provider.py` | provider boundary and key file/descriptor handling |
| `worker_identity.py` | agent id resolution (explicit, environment, ledger adapter) |
| `worker_store.py`, `worker_slots.py`, `worker_gate.py`, `worker_policy.py`, `worker_export.py`, `worker_errors.py`, `core.py` | existing helpers |
| `sandbox.sh`, `agent-in-sandbox.sh` | fixed launchers |

## Tests

```sh
python3 -m unittest discover -s scripts/glm-worker/tests -p 'test_*.py' -v
```

No test contacts a model. `test_sandbox_controls.py` runs the real launchers with a synthetic key;
the executor controls additionally run a scripted agent in place of the CLI where a host allows
bubblewrap, and are skipped elsewhere.
