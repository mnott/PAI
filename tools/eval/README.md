# tools/eval: local-model eval series

Purpose: run the same task sets (hard, easy, short) against each local model, through the raw worker
path and through the router, with capture proxies in front that count stream loops (`loopcut`) and
over-long thinking (`longthink`). One row per (model, path, set) lands in `results.tsv`. Background:
private forge issue APPS/PAI#40.

## Layout

| file | role |
|---|---|
| `models.yaml` | model registry: start command, instances, ports, context, `mem_gb`, stop method, health URL |
| `series.sh` | the driver (this README's main entry) |
| `models-get.rb`, `run-capped.pl` | helpers: read one model entry; wall-clock cap for a cell |
| `lib.sh`, `evalsplit.sh`, `regrade.sh`, `workers-capture.template.yaml`, `capture-proxy.mjs`, `loop-score.ts`, `probe-chat.ts` | the eval harness the driver calls |

## EVAL_ROOT

Default `$HOME/.cache/pai/eval`. Under it: `results.tsv`, `series.log`, `results/<set>/<key>/rep1.json`,
`work/<set>/<key>/`, `capture/<key>/<set>/{a,b}/` (proxy captures), `yaml/` (generated provider yaml),
`strata/` (derived Strata configs), `run/` (pid files). `<key>` is `<model>-<path>`.
Ports: model servers 8046/8047 (inkling 8049); router-path proxies 8055/8056 (providers `eval-a`/`eval-b`);
raw-path proxies 8065/8066 (providers `eval-raw-a`/`eval-raw-b`).

## Run

1. Dry-run first, it prints every step and executes nothing (no `pai` call, no GPU):
   `bash tools/eval/series.sh --dry-run`
2. L0 smoke, one model, one set, raw path: `bash tools/eval/series.sh --models qwen4 --sets short --paths raw`
3. Probe the model through the proxy with `npx tsx tools/eval/probe-chat.ts` (see its header for arguments).
4. Full series (weekend): `bash tools/eval/series.sh`. Options: `--models a,b` `--sets hard,easy,short`
   `--paths raw,router` `--parallel N` `--results DIR` (where `results.tsv` goes).

The series re-executes itself under `caffeinate -dimsu` and records `pmset -g` in `series.log`. `pai power`
is only the battery guard, so no power mode is changed. Before the first model it records the running
runtimes (`pai models --json`), stops them per model (`pai models stop`), and restores them at the end and
on EXIT/INT/TERM. `eval-*`, ollama, docker-model-runner and apple-fm are never stopped.

Per-cell caps (seconds): env `CAP_HARD` `CAP_EASY` `CAP_SHORT` (defaults 14400/7200/3600); per task
`EVAL_TASK_MAX_MIN` (25). Health wait: `HEALTH_TRIES` x `pai worker wait-url --max 590`.

## Resuming

Run the same command again. A cell whose (model, path, set) row exists in `results.tsv` is skipped, a
`timeout` or `fail` row included; delete that row to rerun it. A model that never became healthy gets
`nostart` rows. To redo a model completely, delete its rows and `results/*/<model>-*`.

## Reading results.tsv

Tab separated, header written once: `model path set status pass n wall_s tok_s loopcut longthink ts`.
`status`: ok, timeout (cell cap hit, then moved on), fail, regrade-fail, nostart. `pass`/`n` come from the
`pass=P/N` line of evalsplit (hard: of the regrade). `tok_s` is `-` when the harness does not print it.
`loopcut`/`longthink` are the verdict counts of the capture proxies (a and b summed); the per-request
detail is `capture/<key>/<set>/{a,b}/NNN-loop.json`, and `npx tsx tools/eval/loop-score.ts <capdir>` scores a
capture dir (output in `loop-score.out`).
Quick view: `column -t -s$'\t' $EVAL_ROOT/results.tsv`.

## Grading outside the sandbox

Hard-set grading runs code from the model's work dir, so `regrade.sh <set> <work-dir> <result.json>` must
run outside the worker sandbox: start `series.sh` from a normal terminal, not from a sandboxed worker.

## Adding a model

Append an entry to `models.yaml` (fields as in the existing ones): `kind`, `start` with `{port}`
`{instance}` `{ctx}` (strata: `{config}` and a `strata:` block with base/native/pack), `instances`,
`ports`, `context`, `mem_gb`, `stop`, `health`. Keep `instances.default` at 1 when `2 * mem_gb` exceeds
`mem_limit_gb`; add a `mem_note` for estimates. Check with `bash tools/eval/series.sh --dry-run --models <id>`.
