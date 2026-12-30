# Heavy-job gate (one heavy job at a time, memory floor, cgroup cap)

> Several agents on one host can each start a video render, a full test suite or a
> TypeScript build at the same moment. Each one alone fits in memory; together they
> do not, and the kernel OOM killer then picks its victims: an agent's pane, the
> dashboard, the channel. The heavy-job gate lets such jobs start one at a time,
> only when there is room, and inside a memory cap of their own.

---

## 🎯 What it does / why it matters

- **One heavy job at a time**, host-wide, in arrival order (a FIFO queue in front
  of a global lock). A late arrival never barges in. (The side lane, on by default,
  lets up to three small jobs run beside it: see "Side lane" below.)
- **Memory floor:** a job starts only when `MemAvailable` is at least
  `max(--min-mb, cap + reserve)`, so even its worst case (its whole cap) leaves the
  reserve for everything else. It waits for that up to `--wait-sec`.
- **Its own memory cap:** the job runs in a transient `systemd-run --user --scope`
  with `MemoryMax` / `MemorySwapMax`. A runaway job is OOM-killed inside its own
  cgroup (exit 137); the host and the other agents are not touched.
- **Nothing outlives the job:** when the main process ends, the whole scope is
  stopped, so a backgrounded child cannot keep using memory after the gate has let
  the next job in.
- **Fails closed:** if it cannot measure memory, cannot use its lock or queue, or
  cannot create a scope whose memory cap is verified to be in effect, it does not
  run the job, and it says why with its own exit code.

It is **opt-in**: nothing in Marveen calls it on its own. An agent (by a rule in its
`CLAUDE.md`) or a script wraps a heavy command in it. **Linux only** (it reads
`/proc/meminfo` and uses a systemd user scope).

### When to use it

Wrap a command in the gate when it can take a large share of the host's memory, or
run for minutes:

- video render, ffmpeg encode, Remotion
- full test suite (`npx vitest run`, `npm test`)
- TypeScript build (`npm run build`, `npx tsc`)
- headless browser test (Playwright)
- local LLM batch

Not needed for: one quick ffmpeg operation on a single image (preview, crop,
scale), `ffprobe`, running a single test file.

```bash
scripts/heavy-job-gate.sh --label vitest -- npx vitest run
scripts/heavy-job-gate.sh --max-mem 3G --wait-sec 600 --label render -- node render.mjs
scripts/heavy-job-gate.sh --max-sec 240 --agent backend-dev --label tsc -- npx tsc --noEmit
```

A wait plus the job can be longer than a Bash tool call's timeout: give the tool
call a long timeout, or run it in the background, so the tool does not kill the job
half-way.

A job started detached (`(nohup scripts/heavy-job-gate.sh ... &)`) wakes no session when
it ends. Add `--notify-done` (with `--agent NAME`, or `HEAVY_JOB_AGENT`) and the wrapper
sends one inter-agent message from that agent to itself with the label, the exit code and
the seconds, whatever the exit code was (a queue refusal included). The flag is handled by
`heavy-job-gate.sh`, not by the gate; the job's stdin is `/dev/null` with it. A job run as
a harness background task does not need it.

### Exit codes and what to do

The gate passes the command's own exit code through. Its own codes:

| Code | Meaning | What to do |
|------|---------|------------|
| 64 | usage error (also an invalid environment default) | fix the call |
| 73 | another heavy job held the lock (or older jobs were still queued) for the whole `--wait-sec` | retry later; do not run the job without the gate |
| 74 | the lock file or the queue is unusable | system problem: report it |
| 75 | `MemAvailable` stayed below the floor for the whole `--wait-sec`, or could not be read | retry later, or free memory; do not bypass the gate |
| 76 | the job ran and was stopped because it exceeded `--max-sec` | the job is longer than declared: raise `--max-sec` or split it |
| 77 | no verified memory-capped scope: no `systemd-run`, no user manager, or a `MemoryMax` that systemd accepts but does not enforce (memory controller not delegated, `cap_probe=cap_not_in_effect` in the log) | system problem: report it (for `cap_not_in_effect`, see Requirements); `--allow-uncapped` runs without the cap, logged, only as a conscious decision |
| 128+n | the call got signal n (SIGTERM 143, SIGINT 130, SIGHUP 129) while queued or while waiting for memory; the job never started | the log line says `reason=signal` (`phase=memory` for the memory wait). A call queued with `--label` keeps its place for 30 minutes: start it again with the same `--label` and `--agent` |

A capped job that dies with 137 (or 143) and was not signalled through the gate was
killed by its memory cap or by someone outside the gate;
`journalctl --user -u <unit>.scope` shows which (`Failed with result 'oom-kill'`).

### A rule for an agent's CLAUDE.md

```markdown
## Heavy jobs only through the gate
Video render, ffmpeg encode, full test suite, TypeScript build, browser test and
local LLM batch run only as
`scripts/heavy-job-gate.sh [--max-mem 2G] [--wait-sec 300] --label NAME -- <command...>`.
On 73 or 75 do not run it without the gate: retry later or report it. 74 and 77
are system errors: report them to the main agent.
```

---

## 🛠 How it works

`scripts/heavy-job-gate.sh` is a thin wrapper around `scripts/heavy-job-gate.py`
(Python 3 standard library only). The full contract is the script's docstring.

1. **Queue and lock.** Each call writes a ticket to `store/.heavy-job-queue/`
   (atomic, named by arrival time and pid) and may try the global `flock` on
   `store/.heavy-job.lock` only while no live ticket is ahead of it. Tickets of dead
   processes (or of a reused pid) are removed by whoever sees them, so a crashed
   waiter never blocks the queue.
2. **Memory floor.** After the lock it waits for `MemAvailable >= floor`. The lock
   wait and the memory wait share one deadline (`--wait-sec`). The lock stays held
   during the memory wait, so the jobs behind it wait too, even when their own floor
   is met (#2832). The holder's lock record says so (`phase=memory`, its floor and
   cap), and a queued job's `wait` line names it: `holder_phase: "memory"`,
   `holder_need_mb` (its floor), `holder_max_mb` (its cap), `holder_mem_mb: 0` (its
   job has not started) next to `mem_avail_mb`, and on stderr "the holder's job has
   not started, it is waiting for memory (floor X MB, available Y MB)". A holder
   whose job runs is `holder_phase: "run"`.
3. **Scope.** `systemd-run --user --scope --collect -p MemoryMax=<cap>M
   -p MemorySwapMax=<swap>M -p TimeoutStopSec=5s`. Before anything else the gate
   verifies that a cap really takes effect: a probe scope gets `MemoryMax=64M`, and
   its child must read its own cgroup's `memory.max` back as exactly 64 MiB. systemd
   accepts `MemoryMax` even where the memory controller is not delegated to the user
   manager and then does not enforce it; there `memory.max` reads `max` or does not
   exist, and the gate refuses (77) rather than run the job uncapped while logging
   it as capped. The start line's `capped: true` means this check passed.
   The command's argv reaches the job verbatim: where `systemd-run` knows
   `--expand-environment`, the gate passes `=no`, so `$VAR` and `$$` are not
   expanded by systemd-run (with expansion on, `sh -c 'kill -9 $$'` became `kill -9 $`).
4. **Teardown.** When the main process ends: `systemctl --user stop <unit>.scope`,
   then a bounded check that the cgroup is empty, `cgroup.kill` as the last resort.
5. **Log.** One JSON line per event in `store/heavy-job-log.jsonl`: `wait`, `start`,
   `finish` (exit code, duration, peak memory, OOM kills, scope stop result; a capped
   main-lane job that exited 0 also gets `max_mem_hint`, twice the peak rounded up to
   256M and at least 256M, plus a stderr note "lowers the memory floor X -> Y MB", only
   if that hint lowers the floor `max(--min-mb, cap + reserve)` by at least 256M, which
   also means it is below the cap. The peak is sampled every 0.5 s, so a spike in the
   job's last half second can be missed),
   `refuse` (with a `reason`), `uncapped`, `ollama_unload`, `nested`,
   `nested_unverified`. The `cmd` field is the program name plus the first 32
   characters of its arguments, never the full argv (a token can be passed in argv).
   At 5 MiB the log is rotated once to `heavy-job-log.jsonl.1`.
6. **File modes.** The lock, the tickets and the log are created `0600` and the
   queue directory `0700`, whatever the umask (the lock record carries the
   nested-call token). The lock and the log are never opened through a symlink,
   and must be regular files owned by the caller: otherwise the lock is refused
   (74) and the log line is dropped. An older, wider log is narrowed to `0600`.

### Options and configuration

| Flag | Environment default | Default | Meaning |
|------|---------------------|---------|---------|
| `--min-mb N` | `HEAVY_JOB_MIN_MB` | 2500 | lower bound of the memory floor (MB) |
| `--max-mem SIZE` | `HEAVY_JOB_MAX_MEM` | 2G | the job's `MemoryMax` (a bare number is MB) |
| `--swap-max SIZE` | `HEAVY_JOB_SWAP_MAX` | 256M | the job's `MemorySwapMax` (0 allowed) |
| `--wait-sec S` | `HEAVY_JOB_WAIT_SEC` | 300 | how long to wait for the lock and the memory, together |
| | `HEAVY_JOB_RESERVE_MB` | 500 | the reserve in `floor = max(--min-mb, cap + reserve)` |
| `--label TEXT` | | command name | shown in the queue, the lock record and the log |
| `--max-sec N` | | none | runtime ceiling: stop the whole scope after N seconds, exit 76 |
| `--agent NAME` | `HEAVY_JOB_AGENT` | none | fairness tag (below) |
| `--allow-uncapped` | | off | run without the cap if no scope can be created (logged, warned) |
| | `HEAVY_JOB_STORE` | `<install root>/store` | directory of the lock, the queue and the log |
| | `HEAVY_JOB_SIDE_LANE` | `1` (on) | the side lane (below); `0` or any value other than `1`: off |
| | `HEAVY_JOB_OLLAMA_UNLOAD=1` | off | when memory is short, unload idle ollama models once (`keep_alive=0`) at `HEAVY_JOB_OLLAMA_URL`, else `OLLAMA_URL`. Leave it off if an agent runs on a local ollama model. |

A flag wins over its environment variable.

### Ordering rules on top of FIFO

- **Fairness (`--agent`):** while the lock record names agent X (X's job runs or ran
  last), X's queued tickets let everybody else's go first, so one agent does not
  take the lock back-to-back while another waits.
- **Short lane (`--max-sec N`, N <= 300):** short jobs go before long ones in the
  same fairness class; at most 3 in a row may pass a waiting long job. `--max-sec`
  makes the claim honest: a "short" job that runs longer is stopped (76).
- **Side lane (`--max-mem` <= 1G), on by default:** `HEAVY_JOB_SIDE_LANE=0` (or any
  value other than `1`) turns it off, and the gate behaves as without it. A side-lane job
  is **not exclusive** with the main job: both run at once, and the gate measures
  only memory (not CPU, ports, profile or build directories). Up to three small capped jobs
  may run beside the main one, each holding its own slot lock (`store/.heavy-job.lock.side`,
  `.side2`, `.side3`), in arrival order among such calls, and only if `MemAvailable >=
  max(--min-mb, its cap + the main job's headroom + the headroom of the side jobs already
  running + 1000)`, the headroom being the main scope's `memory.max - (memory.current
  - file)`. Anything unreadable admits nothing. While they run, the main lane's floor
  adds their headroom (1024 per slot when unmeasurable). Calls with a larger cap (the default
  2G) never use it. Its start line carries `side_lane: true` and `beside`. Turn it
  off for every gate caller on the host or for none: a gate with the lane off (or a
  version before it existed, still queued across an update) does not count a side
  job's headroom in its floor, and a version with one side slot counts only `<lock>.side`, not
  `.side2` and `.side3`.

### Nested calls

A gated job that calls the gate again (a test suite that runs a build) runs the
inner command directly, without a second lock, but only if that is verifiable: the
lock is really held, its record carries the job's token (`HEAVY_JOB_TOKEN`, never
printed or logged), and the caller's own cgroup is inside the recorded scope.
Anything else is treated as a normal call and waits in the queue.

### Requirements

- Linux with cgroup v2 and a systemd user manager for the user that runs the
  agents (on a headless host: `loginctl enable-linger <user>`). `MemoryMax` needs the
  memory controller delegated to the user manager:
  `cat /sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/cgroup.controllers`
  should list `memory`. The gate checks this itself on every call (the probe above):
  without delegation it refuses with 77, `cap_probe=cap_not_in_effect`.
- macOS is not supported: there is no `systemd-run` (77) and no `/proc/meminfo`
  (75 even with `--allow-uncapped`).

### Context-guard restart hold

A context-guard restart kills the agent's tmux pane and every process the agent
started, so a gated job of that agent (running, or still queued) would end with 143
or never start, and its output would go to the dying session. The guard therefore
holds a restart it has decided while the agent owns a **running** gated job. A job
that is still queued does not hold it: nothing has started, and the resume prompt
names it. The rules:

- **Which job is the agent's:** the lock records' gate pids (the running job, and a
  side-lane jobs beside it from `<lock>.side`, `.side2`, `.side3`) and the
  queue tickets' pids (the queued ones), each alive with the same process start time,
  whose gate process descends from one of the agent's tmux panes. Labels are never
  used for ownership. The dashboard resolves the paths like the gate (`HEAVY_JOB_STORE`,
  else `<install root>/store`), from its own environment.
- **How long: one bound per restart need.** A hold *episode* is one unbroken run of
  sweeps in which the guard is restarting the agent: restart decisions, and the waiting
  for a busy turn to end inside the same restart sequence. It opens at the first
  restart decision that finds a live gated job, and within it the restart is held at
  most `heavyJobDeferMaxMinutes` (context-guard config, default 45, `0` = never hold,
  capped at 1440), however many gated jobs come and go. It closes at the first sweep
  that is not part of that restart (the context dropped, guard disabled, agent
  stopped, cooldown), when the restart happens, or when the agent's session is
  replaced. The next restart need starts a fresh episode. Open episodes are persisted
  in `store/context-guard-heavy-holds.json`, so a dashboard restart does not reset one.
- **When the bound is used up:** the restart goes ahead. The main agent is told once
  per job per episode before the restart (the main agent's own job: the operator alert
  channel), and the fresh session's resume prompt and the restart notice say which jobs
  were stopped by the restart (with how long the restart was held for them) and which
  had ended before it, with the log path to look up their exit codes. A failed restart
  that already stopped jobs (the stop ran, the start did not) reports them to the main
  agent at once, since no later restart may come for that episode.
- **Ownership not measurable** (no pane pid, lock, queue or `/proc` unreadable, for
  example under `hidepid`, or a remote-host agent): no hold, a WARN line; the jobs
  already recorded are still alerted and reported, and one whose liveness cannot be
  read counts as alive, never as stopped.

### Tests

`python3 scripts/__tests__/heavy-job-gate.test.py`. Hermetic for the most part (fake
`/proc/meminfo`, a temporary lock, queue and log, stand-in `systemd-run` and
`systemctl` first on `PATH`). A LIVE section creates a few small real scopes (200M
cap) to check the teardown and the nested check; it prints `SKIP` and is skipped
where no user scope can be created (CI container), or with
`HEAVY_JOB_TEST_NO_LIVE=1`.

### Known limits

- Ordering uses the wall clock, so a backward clock step can let a later arrival
  sort first.
- A waiter stopped with SIGSTOP at the head of the queue blocks the ones behind it
  until its own `--wait-sec` runs out.
- It only orders and caps the jobs that go through it; a heavy command started
  without the gate is invisible to it, beyond the free memory it measures.
- A gate that is itself SIGKILLed cannot tear down: the kernel releases its lock
  while the job's scope keeps running, so the next heavy job can be admitted beside
  it, with only the memory floor still protecting the host.
- The ticket's arrival time is taken just before the ticket is renamed into place;
  a writer delayed in that window can look older than a waiter that already took
  the lock.
- If the probe passes but `systemd-run` then fails to create the job's own scope,
  that comes back as `systemd-run`'s exit code (usually 1), indistinguishable from
  the job's own exit 1.
