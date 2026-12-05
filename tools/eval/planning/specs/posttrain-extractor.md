# Post-training structure, step 1: a training-data extractor from worker transcripts (APPS/PAI#40 item 6)

Operator decisions (2026-12-04): post-training runs LOCAL only (no transcript data leaves the machine); build the structure now, train/test later; delta approach: a growing dataset, train on a recent window plus a replay sample of older history; keep data, not adapters. NO GPU, no model calls in this job. Commit on worker branches only. L1 plans, L2 implement.

## Build (src/train/ or tools/train/, decide and say why)
1. `pai train extract [--since YYYY-MM-DD] [--out <dir>]`: walk worker records (~/.pai/logs/workers/<id>.status + .jsonl, and the monthly archive dirs — reuse the reader the usage report used: worker 20261204-104136-91677's analyze.py logic or the status/transcript readers in src/workers) and emit one JSONL example per worker run:
   - messages in a chat-training format (system/spec, user turns, assistant turns incl. tool calls and tool results, truncated per turn to a token budget),
   - labels: outcome (done/review/merged/failed/killed/rerouted/fell-through), class, provider/model, route policy, turns, guard denials (count + kinds), antipattern hits (from the antipatterns store if available), loop-guard/stream-loop events, tests run/passed if the report says, wall time,
   - a `keep` verdict for rejection sampling: merged or done/review with no guard denials, no loop events, no reroute.
2. Personal-data filter (mandatory, conservative): drop or mask emails, phone numbers, IBAN/credit-card-like numbers, absolute home paths (/Users/<name>/ → /home/user/), names from the rolodex/contacts list if available, API keys/tokens (reuse src/utils/token-literals scanner); runs in a client/rolodex/jobs/private projects are excluded by default (project allow-list in config `train.projects`, default: PAI, AIBroker, Devon, Strata/tensorfold repos). Report what was dropped per category.
3. Dataset store: an append-only, deduplicated dataset dir with a manifest (counts by label, date range, source ids), so nightly runs add only new examples (delta); a `--window 14d --replay 0.2` sampler that writes the training mix.
4. Tests with fixture transcripts (synthetic, no real data); `npx tsc --noEmit`; a dry run over the real logs that prints only counts (never example content) in the report.

Out of scope here: MLX training, serving adapters, the harness gate (later steps).
