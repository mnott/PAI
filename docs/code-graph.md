# Code graph

The code graph indexes a repository's definitions and references so an agent (or you) can map unfamiliar code in one call instead of grepping, globbing and reading file after file.

## Storage

The index lives in PAI's own database: Postgres when it is configured, SQLite otherwise. Nothing is sent anywhere; there is no telemetry.

## Commands

```
pai code index [<root>] [--force]   index a repo (only changed files are re-read)
pai code explore <query...>         definitions, source, callers and blast radius for a question or symbol names
pai code search <query...>          find symbols by name
pai code callers <name>             where a symbol is called or used
pai code callees <name>             what a symbol calls or uses
pai code impact <name> [--depth N]  files and symbols a change could reach
pai code status                     what is indexed
```

All take `--root <dir>` (default: the repo around the current directory), `--json` and `--limit`; `explore` also takes `--budget <tokens>` and `--depth`. See [`pai code`](commands/code.md).

## MCP tools

- `code_explore` — `query` (a question or symbol names), optional `root`, `budget_tokens` (default 4000), `depth`. Use it instead of grep/glob/read to map an unfamiliar repo; it indexes the repo on first use.
- `code_search` — `query`, optional `root`, `limit`.
- `code_callers` — `name`, optional `root`, `limit`.

- `code_activity` — `file` and/or `symbol`, optional `root`, `limit`. Returns the worker runs that touched it (actor, commit, time), newest first. `code_callers` hits carry `source` and `confidence`.
- `code_summary` — `target` (a key `code:<slug>:<path>`, a directory or a file path; `.` is the repo), optional `root`. Returns the stored module or repo summary.

Headless workers (local and cloud) do not get the MCP tools: their tool surface is the harness's own (Read/Edit/Write/Bash/Grep/Glob). They reach the graph through Bash — `pai code explore <symbol>`, `pai code search <words>`, `pai code callers <name>` — and their brief tells them to use it before grepping an unfamiliar repo. Interactive sessions with the `pai` MCP server loaded get the tools above.

## Module and repo summaries

`pai code summarize [--project <slug>|--all] [--changed]` writes a short summary for every module (a directory with source files) and for the repo: purpose in one or two sentences, entry points, what it depends on and what depends on it. The purpose comes from the local model only (it fails when none is running, never a cloud model), fed a bounded digest of signatures, one-line doc comments and top references; entry points and dependencies come straight from the graph. It runs at background priority, one module at a time.

Rows live in `code_summaries` next to the graph (key `code:<slug>:<path>`, the model, a source hash, the time). A module is regenerated only when its source hash changed; `--force` redoes all. Each summary is also stored as a memory chunk, so the normal embed pass embeds it and `memory_search` finds it. The daemon runs `pai code summarize --all --changed` once a day in the maintenance cycle, for projects whose graph is already indexed. `pai code summary <key|path>` and `code_summary` read a summary back, and `code_explore` adds the summaries of the modules its symbols live in.

## Languages and limits

- Parsed: TypeScript/TSX, JavaScript, Swift, Python. Other files get a file row only.
- Files over 1 MB are skipped, as are `node_modules`, `dist`, `build` and `vendor`. `tools/` and `scripts/` are indexed like any other source dir — they hold real code (Swift bridges, Python report scripts), not build output.
- Files come from `git ls-files`, so untracked and ignored files are not indexed. A nested `.gitignore` (e.g. `tools/apple-fm-bridge/.gitignore` → `.build/`) keeps a dir's own build artifacts out while its source stays in.
- The index is reconciled with the repo when you query it; there is no file watcher.

## Relations across projects and domains

`pai code relate [--project <slug>]` reads the code graphs of the indexed registered projects (and the vault notes, when `vaultPath` is set) and writes relations to the knowledge graph (`kg_triples`; SQLite keeps the same table when Postgres is not configured). A relation that disappears on the next run gets `valid_to`; rows are never deleted.

Keys: `code:<project>[:<path>[#<symbol>]]`, `note:<vault>:<relative path>`, and external keys PAI only holds (`caseleaf:doc|mark|card|turn:<id>`, `caseleaf:passage:<doc>:<sha256>`, `cite:<citekey>`).

| Predicate | Meaning | Confidence |
| --- | --- | --- |
| `depends-on` | package.json / Package.swift / pyproject dependency on a sibling project | EXTRACTED |
| `calls-api` | a file uses an HTTP route or MCP tool another project defines | EXTRACTED (tool), INFERRED (route) |
| `shares-protocol` | the same message/schema type name in protocol-like files of two projects | INFERRED |
| `duplicates` | near-identical function bodies (normalized-token hash, at least 8 lines and 60 tokens) | INFERRED |
| `mentions` | a note links (`[[...]]`), backticks a path or names a symbol | EXTRACTED (path, project), INFERRED (symbol) |
| `cites` | a note holds a `caseleaf://` URL or `[@citekey]` | EXTRACTED |

Query: `pai graph related <key|path|symbol|project> [--depth 1-3] [--domain code,note,external]`, or the MCP tool `graph_related`. `code_explore` adds a "Related elsewhere" section for the matched symbols.

### External graph source

Optional and off by default. In the main config:

```yaml
externalGraph:
  enabled: true
  connectionEnv: PAI_EXTERNAL_GRAPH_URL   # name of an environment variable holding the Postgres connection string
  schema: paperfull_dms
  view: graph_edges
```

The view needs `src_key, dst_key, kind, page_hint, updated_at`. It is read at query time and never copied. When it is unreachable the answer ends with a one-line note and shows the rest.

## Event-loop lag while indexing

`sliceYielder` (`src/codegraph/yield.ts`) hands the loop back every 40 ms of work in the extractor, indexer and resolver. Measured with `.pai-scratch/lag-probe.ts` (not committed): `indexRepo --force` over a 81-file copy of `src/codegraph` + `src/daemon` (3420 symbols, SQLite, no GPU), a 10 ms `setInterval` drift and `monitorEventLoopDelay`, with the yield (HEAD) and with `yield.ts` replaced by a no-op in a copy of `src/`. Two runs each, same machine under other load:

| Variant | max drift (ms) | histogram max (ms) | total (s) |
| --- | --- | --- | --- |
| no yield | 176, 286 | 26, 105 | 20.1, 20.3 |
| yield (HEAD) | 582, 732 | 592, 742 | 19.7, 17.5 |
| split units + worker-thread parse (this change) | 63, 301 | 73, 311 | 2.7, 3.4 |

The "split units" row and its matching before row come from a second probe run (`PAI_CODEGRAPH_DEBUG=1` instruments it): same 81-file tree, `indexRepo --force` after a warm-up index (WASM runtime and grammar compile are one-off), measured on the same quieter machine as the new before run (HEAD, last probe: 99, 124 ms drift, 109, 134 ms histogram max, 2.1, 2.1 s; CPU between loop turns 133, 158 ms, after 50, 66 ms; the 301 ms run had no CPU spike, it is machine load). The machine load (load average 25-30) makes wall-clock drift swing by hundreds of ms between runs; the CPU time between two loop turns is steadier (HEAD 74-193 ms, after 50-66 ms).

Which unit stalled (`PAI_CODEGRAPH_DEBUG=1` logs every synchronous unit of 20 ms or more, with its size): one SQLite write transaction per file (a 3.7k-row file 135-200 ms, small files 50-130 ms under load; not fsync, `synchronous=NORMAL` did not change it), one `setRefTargets` transaction for all ~6.6k links (182 ms), one `unresolvedRefsInFiles` query over every changed file (107-135 ms), a WASM parse of a 60 KB file (125 ms, about 1.5 ms/KB), and the 40 ms slice budget on top of whichever unit crossed it. Fixes: large files are written in 150-row transactions with a yield between (SQLite only; the file row carries an empty hash until the last chunk, so an interrupted write is re-indexed; Postgres is already async); link writes go in batches of 500 and the unresolved-ref query in batches of 20 files; `SLICE_MS` is 15; a file of 24,000 chars or more is extracted in one long-lived worker thread (`extract/thread-client.ts`, entry `extract-thread.ts`, started lazily, unref'd while idle) that returns the symbols and refs as plain data, so the full file is always indexed (a first attempt capped the parse at 48 KB; it dropped symbols past the cut and was rejected). Small files stay on the main thread; if the worker cannot start, extraction falls back to the main thread. Left: the cold first parse of a file under 24 KB after process start (about 150 ms) and the sync `git rev-parse` in `graphRoot` (up to 1 s under load 27) are not split.

Finding: in a standalone process the yield did not lower the worst stall, so the lag is not a loop-hold across files; the longest stalls are single synchronous units (one WASM parse of a large file, one SQLite batch), which a slice boundary cannot split. The yield stays as the guard against the multi-minute hold seen in the daemon (the test in `codegraph.test.ts` asserts a timer fires during a 120-file index), but it is not a latency fix: capping a stall needs a smaller unit of work (chunked parse, smaller write batches). In the daemon, the `load-watch` BLOCKED lines remain the ground truth; compare them before and after any such change. The full repo (1200+ src files) did not finish within 100 s in the probe, so the numbers above use the smaller tree.
