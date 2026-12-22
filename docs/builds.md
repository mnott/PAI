# Builds: one machine-wide queue

Heavy builds and simulator test runs used to run in parallel from several sessions and workers (load average ~47 on an 18-core machine) and orphaned build processes outlived killed workers. PAI now runs them through one queue, and the PreToolUse guard enforces it.

## Running a build

```
pai build run [--full] [--label L] [--kind build|test] [--pane] -- <command...>
```

- One lock for the whole machine. `builds.slots` in the main PAI config sets how many builds run at once (default 1). Waiting builds start FIFO.
- Simulator/device test runs are a separate pool: `builds.testSlots` (default 2), taken with `--kind test`. Compiling and testing no longer wait on each other; tests wait only for other tests. `PAI_BUILD_SLOTS` / `PAI_TEST_SLOTS` override the config for one process.
- A held lock never starves its waiters. `builds.stallReleaseMinutes` (default 15, env `PAI_BUILD_STALL_RELEASE_MINUTES`): a running build with no output for that long whose process tree uses under 5 % CPU (or is gone) is released: `sample <pid> 5` (macOS) and a `ps` of the tree are saved to `<PAI home>/logs/builds/<id>.stall.*`, the tree is killed by exact pid, the ledger gets `BUILD-STALL-RELEASE` (pid, command), and the holder and waiters see `build lock released: <id> stalled <n> min without output; retry`. `builds.maxWaitMinutes` (default 30, env `PAI_BUILD_MAX_WAIT_MINUTES`): a waiter gives up after that long with exit 6, naming the holder, its age and its last output time. Stall alerts go straight to the owner's session and are retried until delivered.
- While waiting it prints a heartbeat every 30 s: `build queued: position 2, behind <label> from <session>, waiting 3m`.
- The child runs at low CPU priority (`taskpolicy -b` on macOS, `nice -n 10` elsewhere; `builds.background: false` in the main PAI config runs it unwrapped, read per build, no daemon restart; a build started by a worker still inherits the worker's own priority, `workers.priority.background`), in its own process group, with the output teed to `<PAI home>/logs/builds/<id>.log`.
- No pane opens by default: the build log and the caller's own output are where the build is seen (a session's `pai build run` prints every queue heartbeat there). `--pane` opts in to a visible pane for the whole wait + build; inside a worker or an enclosing pane run never one. If a pane cannot open or its wrapper does not connect, the build still runs directly — with its own exit code — and one line says so.
- The whole tree dies with the caller: SIGTERM/SIGINT/SIGHUP kill the group, a reparented caller (shell gone) is detected within a second, and a detached watcher kills the tree if the gate itself is SIGKILLed. Any later queue read also prunes tickets of dead gates and kills their trees.
- A worker that is killed (`pai worker kill`, SIGTERM of its run) or loop-stopped releases its builds and its build tree is killed.
- Compilers Xcode's build service started for a job (swift-frontend, clang, ld, ... — not in the gate's process group, reparented to launchd) are reaped when the job ends, normally, killed or caller died: processes whose command line names the job's cwd or derived data path and no other running job's path get SIGTERM, SIGKILL after 5 s (`BUILD-REAP` line). The daemon also sweeps every 60 s for ppid-1 compilers older than 2 min that match no running job.

## Test jobs and simulators

`pai build run --kind test -- <cmd>` (and `pai build lock --kind test`) takes a test slot. The gate records which simulators are booted when the job starts; when it ends (normal exit, killed, caller died) it runs `xcrun simctl shutdown <udid>` for the ones the job added, so idle simulators do not keep burning CPU. Simulators that were already up are left alone. If the gate itself is SIGKILLed, the detached watcher does the same cleanup.

## Delta by default

The gate sets `PAI_BUILD_MODE=delta` (default) or `full` (`--full`) in the child's environment. It does not decide how to build deltas: project build scripts read the variable. Use `--full` only for a release or when asked.

### Keeping deltas cheap with parallel workers

Each worker has its own worktree, and a fresh worktree builds everything once. For Xcode, do not
copy or APFS-clone a warm `DerivedData` into the new worktree: Xcode keys its intermediates by
absolute path, so a clone at a different path still builds cold (measured: 262 s to clone, then 959
cold compiles). What works is a small set of persistent build trees at fixed paths, one per build
slot (`<target>-1` … `<target>-N`), each with its own lock: the door script syncs the worktree's
sources into a free tree and builds there. Each tree is cold once, then only changed files compile.

## Build keys: one target, one at a time

```
pai build run|lock --key <name> -- <cmd...>      # or env PAI_BUILD_KEY (for doors)
```

Jobs with the same key run one at a time, FIFO within the key, still inside the machine-wide slot limit; different keys overlap up to `builds.slots`. A key-blocked job does not hold a free slot from a later job with another key. A door builds one target per key (`myapp-mac`, `myapp-ios`), so same-target jobs queue onto one warm build tree and stay deltas instead of each cold-building its own. `pai build queue`, `pai worker ps` and the cockpit show `[key]` next to each job and, for a waiting one, `same key as <job>`.

Without a key the gate derives one: for a script (`tools/build.sh test mac`) `<repository>:<script>:<last non-flag argument>`, so `tools/build.sh test mac` and `tools/build.sh install mac` share `<repository>:tools/build.sh:mac`; for an Xcode build with `-scheme X`, `<repository>:xcodebuild:X`. `<repository>` is the main worktree root shared by all git worktrees of the repo (the cwd outside git), so a worker's worktree and the main checkout serialise; any other command has no key. `--key` wins over `PAI_BUILD_KEY`, which wins over the derived key.

A re-run of the same door from the same owner supersedes its own earlier job: when a waiting ticket is created with a key and an older waiting ticket with the same key and the same owner exists (owner = the worker id when the ticket has one, else the session, so two workers of one session are never merged), the older one leaves the queue and its gate notices on its next poll and exits 4 without running the command (`pai build: superseded by <id> (same key, same owner; the newer tree wins)`). Incident 2026-10-28: a worker that re-ran its door while its earlier job still waited stacked duplicate same-key tickets, and every duplicate added a full build (~5 min) for everyone. A RUNNING ticket is never superseded; a ticket without a key never is.

## Gate exit codes

The command's own code passes through; 127 means it could not be spawned; signals are 129 (SIGHUP), 130 (SIGINT), 143 (SIGTERM). The queue's own answers: **4** = superseded by a newer same-key same-owner waiting ticket; **5** = released by the operator (`pai build release`). Neither is 3: 3 is a door's `--wait` "still running, call again" — a door must not poll a job that is gone.

## `pai build release <id>`

Takes one ticket out of the queue. A waiting ticket leaves and its gate exits 4 with a `released by operator` line without running the command. A running ticket's build tree gets SIGTERM, SIGKILL after 5 s and its gate exits 5. Intended for a STALLED job (`pai build queue` marks it) or one nobody wants any more.

## Compiler parallelism: PAI_BUILD_JOBS

The gate exports `PAI_BUILD_JOBS = max(2, floor(cores / builds.slots))` to the child (cores = `hw.perflevel0.physicalcpu + hw.perflevel1.physicalcpu` on macOS, else `os.cpus().length`; an already set `PAI_BUILD_JOBS` is kept), so all running builds together do not oversubscribe the machine (18 cores, 3 slots: 6 each). Doors pass it on:

```sh
#!/bin/sh
exec pai build lock --key myapp-mac -- xcodebuild -scheme App -jobs "${PAI_BUILD_JOBS:-2}" "$@"
# swift build -j "$PAI_BUILD_JOBS"; cargo build -j "$PAI_BUILD_JOBS"; gradle --max-workers="$PAI_BUILD_JOBS"
```

## Seeing the queue

- `pai build queue`, the blocks `builds (3 slots)` and `tests (2 slots)` in `pai worker ps` and in the cockpit worker panel.
- MCP: `build_queue` (`action=list`, or `action=next` with an `id` to give a waiting build the next slot; a running build is never interrupted).
- `pai build next <id>` does the same from the shell.

## Enforcement

The PreToolUse Bash guard (interactive sessions and workers) denies raw `xcodebuild`, `xcrun simctl ... (test|launch|boot)`, `swift build|test`, `gradle(w) build|test|assemble...` and `cargo build|test`, also inside `bash -c`, pipes and `&&` chains. Allowed: `pai build run ...`, `pai build lock ...` and registered doors. Informational calls (`xcodebuild -version`, `swift --version`) and mere mentions (`echo xcodebuild`) pass.

The guard classifies each heavy command: raw `xcrun simctl ... (boot|launch|test)` and `xcodebuild test|test-without-building` are kind `test`, everything else heavy is kind `build`. The deny message names the kind and, for tests, suggests `pai build run --kind test -- <cmd>`. Doors pass `--kind` to `pai build lock` themselves.

Deny message: *Builds go through the machine-wide queue: use `pai build run -- <cmd>` (or this project's door <door>); deltas by default, --full only for a release.*

## Project doors: `.pai/builds.yaml`

```yaml
doors: [tools/build.sh]      # scripts that may be called directly
patterns: ['^make ios']      # extra regexes (matched on the command) that count as heavy
```

A door is a script that wraps its real command in the same lock:

```sh
#!/bin/sh
exec pai build lock -- xcodebuild -scheme App "$@"
```

`pai build lock` is `pai build run` for door scripts; inside a `pai build run` it just runs the command, so nesting cannot deadlock. The guard cannot read a script's mind: it allows any registered door. The door owner must call `pai build lock` inside it; `pai build doctor` flags doors that are missing or never call it.
