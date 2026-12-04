# The "[pai tests] PAI has N tests (over 500). Run `clean up tests`." notice can never clear

No GPU, no local models. Commit on your worker branch only. No new committed test files: prove it with a scratch run in .pai-scratch, per tests/KEPT.md governance.

## Evidence (2026-12-04)
- The mailbox digest repeats `[pai tests] PAI has 1967 tests (over 500). Run \`clean up tests\`.` (14:18, 14:49, 15:19, 16:14 ...).
- `pai tests prune` (dry run, 15:20) said: `drop 6 of 129 test files, keep 123 incl. support files (2019 tests)`. Those 6 were pruned and merged at 00dfc5ef.
- After the prune, the governed core is still ~1960 tests, so the 500 threshold can never be met by the sanctioned cleanup. The notice fires forever and sessions learn to ignore it.

## Fix (root cause)
Find where the notice is produced (grep "over 500" / "clean up tests"). Make it actionable. It fires only when `pai tests prune` would actually drop something: compute or reuse the prune plan's drop list, cached so the notice stays cheap. It names the count of files to drop, e.g. "PAI: 6 test files outside the governed core (tests/KEPT.md). Run `clean up tests`." With nothing to drop, there is no notice. Keep a trend signal if one exists (file-count growth) but not as a nag. Do not lower the governance itself.

## Proof
A scratch run against the current repo (prune plan empty after 00dfc5ef) shows that no notice is produced. A scratch fixture with an un-KEPT test file produces the notice naming it. Run the touched existing tests and `npx tsc --noEmit` with a long timeout, and report its real exit code.

Commit: `fix(tests): the test-count notice fires only when the prune plan would drop files`.
