# Isolated coding worker

The Python CLI in [`scripts/glm-worker/`](../scripts/glm-worker/README.md) runs an explicitly requested coding task against a fixed Git commit. It produces a patch and test evidence for the developer to inspect. It does not apply the patch to the source repository, merge it, publish it, or start a service.

This version requires Linux and usable bubblewrap isolation. Z.ai is the first provider; credential loading belongs to a provider interface so another provider can be added separately. The worker does not search other agents' credentials or choose an alternative provider when execution fails.

## Execution boundary

The worker exports only the selected tracked files from the original commit. It checks paths and content before any model request, and keeps protected acceptance tests bound to that original export. The source checkout is not mounted into the coding environment.

The coding process runs with a private home, temporary directory, environment, process namespace and network namespace. A narrow proxy permits the configured provider host. The owner supplies a credential through a private file or open descriptor; credential values are not command-line arguments. The evaluator runs a fresh original tree plus the proposed patch without the provider credential or proxy.

Inspect the full patch and run the project's own checks before deciding whether to accept the result. An acceptance record is a developer decision, not an instruction to apply or release code. Owner attribution does not authenticate mutually hostile processes sharing the same operating-system user.

## No external dependencies in this version

The first upstream version runs self-contained tasks only. An existing `node_modules`, or any other external dependency directory, is never mounted, scanned or copied into the coding environment: the worker refuses such a request before a run, a credential read or a process exists. The `--node-modules` option of the CLI is kept only to return that refusal. Node and dependency support requires a later, separate change that brings dependencies in as a sanitized, gate-checked snapshot.

## One explicit continuation

An unfinished task can retain useful edits even when its tests fail or its coding process stops. The `continue` command admits one manually requested child of a completed, same-owner original run with exit 5 or 6, before a final acceptance decision.

The child keeps the original task, base commit, include policy, protected tests and execution limits. It starts from a newly checked copy of the retained edits. The parent stays unchanged, and the final child patch includes both the retained edits and the child's changes relative to the original base. The worker neither retries automatically nor creates a continuation chain.

See the [CLI guide](../scripts/glm-worker/README.md) for prerequisites, credential provisioning, exact commands, local data storage and exit statuses. No dashboard, database migration or production configuration change is needed for this developer tool.
