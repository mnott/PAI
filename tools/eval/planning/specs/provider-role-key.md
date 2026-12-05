# workers.yaml validator rejects the provider key `role` (follow-up to ac917467)

No GPU, no local models. Commit on your worker branch only. No new committed test files: prove it with a scratch run in .pai-scratch, per tests/KEPT.md governance. Editing an existing test file is fine.

## Evidence (2026-12-04 15:40)
ac917467 made `role: eval` (and any role other than main) exclude a provider from local worker routing (src/workers/config.ts, src/workers/local-candidate.ts). Adding `role: eval` to eval-a in ~/.pai/workers.yaml and running `pai config confirm` failed:
```
FAIL providers provider eval-a invalid: unknown key "role"; allowed: enabled, url, instances, key_file, key, tier, models, protocol, engine, upstream_url, env, note, router, contract, prompt, quota_probe, quota_skip_at, quotaSkipAt, worker_model, t...
proof failed: restored config.yaml, workers.yaml
```
So the `role` key that the routing code reads cannot be written to the live config at all.

## Fix
Find the provider allowed-keys list used by the config proof/validator (grep for "unknown key" and "quota_skip_at"). Add `role` there with its value validation: the same values config.ts accepts (main, helper, eval). Check that docs listing provider keys (docs/commands/worker.md or docs/workers*.md) mention `role`.

## Proof
In a scratch copy of a workers.yaml with `role: eval` on a provider, the validator passes; with `role: bogus` it fails with a clear message. Run the touched existing tests and `npx tsc --noEmit` with a long timeout, and report its real exit code.

Commit: `fix(config): workers.yaml providers accept the role key (main|helper|eval)`.
