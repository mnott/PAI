# KLD tooling (quantization loss vs a BF16 reference)

Consolidated from the scripts that produced the published "KLD vs BF16" numbers. Data lives outside the repo, under
`$HOME/.cache/pai/strata-bench/r3/kld/` (`ref/`, `base/`, `suite*/`, `student/`, `out/`); the scripts expect their own copy in
`$K/tools`. Method: `Top-and-KLD/` (vendored, MIT, `python3 -I -m pytest -q`).

## Scripts
| Script | Does | Inputs | Outputs |
|---|---|---|---|
| `fetch-ref.sh [DEST]` | resumable download of the BF16 GGUFs (`ONLY=qwen4\|inkling`, optional `HF_TOKEN`) | HF repos | `$K/ref/...` |
| `make-suite.py --family F --vocab-gguf G [--out D] [--tokenize-bin llama-tokenize]` | builds the 3 text segments (prose, code, agent) and the ids json | vocab GGUF | `suite*/{prose,code,agent}.txt`, `ids-F.json` |
| `make-base.sh FAMILY BF16_GGUF [OUTDIR]` | reference logits per segment with `llama-perplexity --kl-divergence-base` | BF16 GGUF, `$SUITE` | `base/FAMILY/{seg}.base` + `.log` |
| `score-gguf.sh FAMILY LABEL QUANT_GGUF` | llama.cpp built-in KLD of a quant against the base files | base files, quant GGUF | `out/FAMILY/LABEL/{seg}.log` |
| `score-mlx.py ids-from-base\|mlx-dump\|score\|selftest` | MLX/Strata path: rewrite ids from the base tokens, dump student logits, score with Top-and-KLD float64 math | base dir, ids json, MLX model | `student/...`, `out/.../X.json` |
| `base-stats.py --base-dir D [--json F]` | teacher entropy / top-1 gap per segment (why one segment has higher KLD) | base files | stdout / json |
| `kld-run.sh`, `kld-run2.sh`, `kld-mlx3.sh` | the actual run drivers (round 1, round 2 redo, MLX oQ4e redo with fixed ids). They call `pai freeze`/`thaw`, kill the local model server and build llama.cpp: read before running | | |

Env for `make-base.sh` / `score-gguf.sh`: `LLAMA_BIN` (dir with `llama-perplexity`), `NGL` (GPU layers, default 99; Qwen4 BF16
is ~111 GB, use `NGL=0` on 128 GB), `SUITE`, `THREADS`. Base and score must use the same llama.cpp build.

## Rules and caveats
- `-c 1024`, two chunks: `llama-perplexity` needs at least 2*n_ctx tokens, so every segment has >= 2048 tokens. It runs two
  independent 1024-token chunks (tail ignored), forces BOS at each chunk start and scores positions 512..1022 of each:
  2 x 511 = 1022 tokens per segment. `make-base.sh` and `score-gguf.sh` must use the same `-c`.
- Fail loudly on an empty base file: both shell scripts exit non-zero on a `llama-perplexity` error, `E perplexity:` in the log,
  a base file under 1 MB (old 12-byte `.base` files are redone), or no KLD line in the score log. Never score against a
  missing or tiny base file.
- MLX ids-from-base alignment: the tokens llama.cpp evaluated are the ground truth. `score-mlx.py ids-from-base` rewrites the
  ids json from the base files (a literal `\n` unescaped by `llama-tokenize` had shifted tokens); `mlx-dump --base-dir` feeds
  exactly those tokens and saves `<seg>.tokens.npy`; `score` checks base tokens against ids and student tokens and aborts on a mismatch.
- Not comparable: the llama.cpp base file stores logits as uint16 per row and clips log-probs at max-16 nats, so the MLX KLD
  computed from it is not comparable to llama.cpp's own KLD. For MLX report top-1 agreement and NLL, not KLD.
- llama.cpp KLD has no top-5 and its percentiles are per run, not pooled over segments.

## Provenance
Replaces three unmerged branches (KLD fairness prep, round 2 redo, MLX alignment). The live scripts were a superset of every
branch version: the branch `score-mlx.py` files lacked `ids-from-base`, the token checks and `--base-dir`; `make-suite.py`,
`score-gguf.sh`, `make-base.sh` were identical to the MLX-alignment branch. Only change vs live: `score-mlx.py` no longer
looks for `Top-and-KLD` under `$HOME/.cache/...` (uses the sibling directory), and run scripts use `$HOME` throughout.
