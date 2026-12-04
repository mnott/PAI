# Training data from worker runs

`pai train extract` and `pai train mix` (code: `src/train/`) turn finished worker runs into a local, privacy-filtered chat dataset. No GPU, no model calls, no network.

## extract

`pai train extract [--since YYYY-MM-DD] [--out <dir>]` reads `<id>.status`, `<id>.prompt` and `<id>.jsonl` from the workers log dir and its `archive/<YYYY-MM>/` months. One example per finished run:

- `messages`: the spec as user turn, then assistant turns (with tool calls) and tool results, each cut to a token budget (`--turn-tokens`, default 2000, about chars/4).
- `labels`: outcome (merged/done/review/failed/killed/rerouted/fell-through), class, provider, model, route policy, turns, guard denials (count and hooks), antipattern firings, loop events, tests run/passed from the report's `t=` line, wall seconds.
- `keep`: true iff merged, done or review, with no guard denials, no loop events and no reroute.

Dataset dir (default `PAI_HOME/train`) is append-only: `examples-YYYY-MM.jsonl` plus `manifest.json` (counts by outcome, date range, source ids, content hashes). A run is added once per content hash, so a nightly run adds only new examples. The command prints counts only.

## Privacy filter (`src/train/redact.ts`)

Masked in every turn: emails, phone numbers, IBAN-like and Luhn-valid card numbers, `/Users/<name>/` becomes `/home/user/`, API keys and tokens (the `src/utils/token-literals` patterns), and names from the contacts list (`train.contactsFile`, or `PAI_HOME/rolodex.txt`; one name per line or a JSON array). Only runs of projects in config `train.projects` (default PAI, AIBroker, Devon, Strata, tensorfold) are read; a path, topic, label or spec naming capgemini, rolodex, jobs or private is excluded, as is a run with no recognised project. The command reports runs dropped by reason and masked counts by category.

## mix

`pai train mix --window 14d --replay 0.2 [--all] [--out <dir>]` writes `<dir>/mix.jsonl`: every keep=true example of the last N days plus older ones so that `--replay` is their share of the mix (deterministic, ordered by hash). `--all` includes keep=false examples.
