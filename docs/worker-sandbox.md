# Worker write sandbox

Workers run their Bash under Claude Code's built-in OS sandbox (Seatbelt on
macOS). A CLI a worker invokes (a test suite, an installer, `rolodex import`)
can no longer write live user data such as `~/.claude.json` or a vault: writes
are confined to an allowlist. Reads and network stay open.

Allowed writes: the worktree (the run's cwd), the worker log dir, the PAI logs
dir, `$TMPDIR`, `/tmp`, the repo's shared git dir (commits from a worktree),
and caches (`~/.npm`, `~/.cache`, `~/.pub-cache`, `~/.dart`, `~/.swiftpm`,
`~/.cargo`, `~/.gradle`, `~/.m2`, `~/.bun`, `~/Library/Caches`, Xcode DerivedData).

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
