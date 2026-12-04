# Merge gate: the override flag PAI_MERGE_ALLOW_TEST_LOSS leaks into the gate's own test run

No GPU, no local models. Commit on your worker branch only. Do not commit new test files: prove with a scratch run (.pai-scratch), per tests/KEPT.md governance.

## Evidence (2026-12-04 15:27)
`PAI_MERGE_ALLOW_TEST_LOSS=1 pai worker merge 20261204-152226-34873` (a governed test prune that deliberately removes src/mcp/skill-text.test.ts and src/workers/deliverable.test.ts) ended with:
```
MERGE REVERTED: related tests failed: |unit| src/workers/merge-kept-loss.test.ts > KEPT-loss scan over a real branch > removing a KEPT row of a test that still exists fails the merge and names it, |unit| src/workers/merge-kept-loss.test.ts > build-output scan over a ...
```
Cause: src/workers/worktree.ts:2644 and :2882 read `process.env.PAI_MERGE_ALLOW_TEST_LOSS`. The gate runs vitest as a child with the merge's environment, so the tests that assert "the loss scan fails the merge" see the override and pass through. The override is meant for the merge decision only, never for the tests the gate runs.

## Fix (root cause, one place)
Where the merge gate spawns its test command (tsc + vitest, the related-tests run, and the smoke start if it spawns a child pai), build the child env without `PAI_MERGE_ALLOW_TEST_LOSS`, and without any other merge-control override such as other PAI_MERGE_* flags. Read them where they are used and list which ones you strip. Use one shared helper if the gate spawns tests in several places. Grep every spawn site.

## Proof
1. Scratch reproduction: with the flag set in the parent, the gate's test child env does not contain it. Show the env check output.
2. Run `npx vitest run src/workers/merge-kept-loss.test.ts` with `PAI_MERGE_ALLOW_TEST_LOSS=1` exported in the shell. It passes after the fix.
3. Run `npx tsc --noEmit` with a long timeout and report its real exit code.

Commit: `fix(merge): the gate's test run never inherits merge override flags`.
