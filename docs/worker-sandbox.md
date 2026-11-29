# Worker write sandbox

Workers run their Bash under Claude Code's built-in OS sandbox (Seatbelt on
macOS). A CLI a worker invokes (a test suite, an installer, `rolodex import`)
can no longer write live user data such as `~/.claude.json` or a vault: writes
are confined to an allowlist. Reads and network stay open.

Allowed writes: the worktree (the run's cwd), the worker log dir, the PAI logs
dir, `$TMPDIR`, `/tmp`, the repo's shared git dir (commits from a worktree),
`~/.pai/locks` and `~/.pai/state` (so the `pai` CLI works inside an L2: test-slot
locks, queue/state files, pane-exec sockets — `pai worker test-run`,
`pai build lock`, `pai pane run`), and caches (`~/.npm`, `~/.cache`,
`~/.pub-cache`, `~/.dart`, `~/.swiftpm`, `~/.cargo`, `~/.gradle`, `~/.m2`,
`~/.bun`, `~/Library/Caches`, Xcode DerivedData).

`allowUnsandboxedCommands` is false, so the model cannot retry outside the
sandbox, and `failIfUnavailable` is true, so a run never starts unsandboxed.

```yaml
workers:
  sandbox:
    enabled: true          # default; false switches it off
    allowWrite: ["~/.my-tool-cache"]   # added to the list above
```

Network is unrestricted (`enableWeakerNetworkIsolation` keeps `gh`/Go TLS working on macOS).

`PAI_WORKER_NO_SANDBOX=1` disables it for one run. The block is written into
the run's generated `--settings` file (`slimProfileArgs`, `src/workers/sandbox.ts`),
for headless runs and pool slots alike. The Edit/Write tools are not covered
by it; the PreToolUse guards still handle those.

## L1 orchestrators are not sandboxed

A Seatbelt profile is inherited by every child, so a sandboxed L1 could not
spawn its L2s: `ps` and the pane-exec socket listen died EPERM and the children
went "lost" (2026-11-29). Runs of class `orchestrate`/`plan` therefore get no
sandbox block; every L2 gets its own sandbox from its own launch settings, and
a sandboxed process must never be the parent of a worker run. The class comes
from the run's own `--class` argv or its own `PAI_WORKER_CLASS` (deleted at the
spawn boundary by `buildRunEnv`), never inherited.

## Limits inside an L2

- `ps` and `sysctl` reads are denied inside a sandboxed L2; process listing and
  machine inspection belong to the L1/daemon.
- A nested `git clone` inside a worker's scratch fails on `.git/hooks` templates
  and the `.git/config` lock (the shared git dir allowlist covers commits, not a
  fresh repo's internals). Clone with `--template=` pointing at an allowed dir,
  or avoid writing `.git/config` in nested clones.
- Verify after merge with `pai worker sandbox-check`: it starts a probe exactly
  as an L2 runs and asserts home write denied, worktree write ok,
  `~/.pai/locks` ok, `pai worker ps` works, and a pane-exec socket can listen.
