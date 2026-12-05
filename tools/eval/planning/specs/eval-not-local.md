# Eval-only providers (eval-a, eval-b) must never be a --local target or appear in the local hint

No GPU, no local models; do not start or probe model servers. Commit on your worker branch only. No new committed test files: prove with a scratch run in .pai-scratch, per tests/KEPT.md governance. Editing an existing test file is fine if needed.

## Evidence (2026-12-04 15:36)
While L0 runs a benchmark through the router, `pai worker local` prints:
```
local: eval-a (eval-model), eval-b (eval-model) running — use `pai worker run --local`
```
and the same line is injected into every session's prompt hook. eval-a and eval-b are in ~/.pai/workers.yaml with the note "eval only - model under test behind capture proxy 8055 (via router); never in a mode chain or class map". They are loopback, enabled, and router-enabled, so isLocalCandidate accepts them.

Today's merge b62a32ac added `isHelperOnly` / `isWorkerLocalCandidate` in src/workers/local-candidate.ts (a provider with `role: helper` or the built-in apple-fm never serves a local worker). It is used by resolveLocalProvider, findLocal, routeChoices/configuredLocal and the status hint.

## Fix (one place)
Generalize that check. A provider whose `role` is set to anything other than a worker role is never a local worker candidate; add `role: eval` as a recognised value. Read how `role` is typed and validated in src/workers/config.ts. Then mark eval-a and eval-b with `role: eval` in ~/.pai/workers.yaml: run `pai config arm` before and `pai config confirm` after. If the sandbox refuses that write, say so and give the exact two lines for L0. An explicit `--provider eval-a` must still work, because the benchmark uses it.

## Proof
`pai worker local` no longer lists eval-a/eval-b while they run. Show a scratch check that resolveLocalProvider with only eval-a up raises NoLocalServerError, and that `--provider eval-a` still resolves. Run the touched existing tests and `npx tsc --noEmit` with a long timeout, and report its real exit code.

Commit: `fix(routing): eval-only providers (role: eval) are never a local worker target`.
