# Top and KLD

Exact **Top-1 / Top-5 Agreement** and **Forward KL Divergence (KLD)** methodology, agent evaluation contract, and reference float64 scorer for comparing a compressed or modified language model against a reference checkpoint.

---

## Why Top Agreement + Forward KLD?

Downstream task benchmarks can be noisy, slow, and coarse-grained. Comparing a candidate (**student**) model directly against a full-precision reference (**teacher**) model on next-token logit distributions measures **distribution fidelity per token** across thousands of tokens with zero sampling variance.

Two primary metrics work together:

1. **Top-1 Agreement (`top1_agreement`)** — the fraction of token positions where the candidate's greedy argmax ($\arg\max_v Q(v)$) matches the reference model's greedy argmax ($\arg\max_v P(v)$). Directly measures how often greedy decoding selects the same next token.
2. **Forward KL Divergence (`kl_mean`)** — the average information lost (in nats) when approximating the reference distribution $P$ with the candidate distribution $Q$:
   $$\mathrm{KL}(P \,\|\, Q) = \sum_{v=1}^{V} P(v) \left(\log P(v) - \log Q(v)\right)$$
   While Top-1 tracks only the winning token, forward KLD captures **probability calibration, runner-up rankings, and sampling behavior** (temperature, top-$p$, top-$k$). Two candidates can have nearly identical Top-1 while differing dramatically in KLD.

Five companion diagnostics are computed in the same float64 pass:

- **Top-5 Agreement (`top5_agreement`)** — fraction of positions where the reference argmax appears inside the candidate's top 5 tokens.
- **Global KL Percentiles (`kl_p50`, `kl_p95`, `kl_p99`)** — separates typical-token divergence (`p50`) from rare tail spikes (`p99`).
- **Total Variation Distance (`tv_mean`)** — bounded $[0, 1]$ L1 probability distance: $\frac{1}{2}\sum_v |P(v) - Q(v)|$.
- **Shifted NLL & Perplexity Delta (`nll_delta`, `student_ppl` vs `teacher_ppl`)** — ground-truth cross-entropy change on the actual next token.
- **Exact Two-Sided McNemar Test (`mcnemar`)** — paired exact binomial test on discordant ground-truth predictions (tokens only the reference gets right vs tokens only the candidate gets right).

---

## Exact Measurement Protocol

Scores are only comparable when all candidates follow the exact same scoring contract:

### 1. Same Reference Model, Same Sequences, Same Masks
- Score every candidate against the **exact same reference logits** produced on the exact same input token IDs and boolean masks.
- Never compare a score measured against Reference A (or Suite A) to a score measured against Reference B (or Suite B).
- Always use the native full-precision checkpoint as the reference, never another compressed checkpoint.

### 2. Float64, Full Unpadded Vocabulary
- Upcast both reference and candidate logits to **`float64`** before computing `logsumexp`, softmax, KL, TV, or NLL.
- Score the **entire real vocabulary** (`logits[:, :vocab_scored]`). Do not use top-$k$ truncated softmax approximations, which omit probability mass shifted into the tail and understate KLD.
- Slice off any dead output-projection padding columns (`vocab_padded > vocab_scored`) before softmax.
- Fail closed if any logit in the scored columns `[:, :vocab_scored]` is `NaN` or `Inf`.

### 3. Exact Alignment (Same-Row vs Shifted)
For a sequence of length $L$ with token IDs $x_0, x_1, \dots, x_{L-1}$ where logits row $t$ predicts token $t + 1$:

| Metric Group | Logits Rows | Target | Mask Applied |
|---|---|---|---|
| **Distribution match** (`kl`, `tv`, `top1`, `top5`) | `logits[0 : L]` | Reference distribution at row `t` | `mask[0 : L]` |
| **Ground-truth NLL / PPL / accuracy / McNemar** | `logits[0 : L-1]` | `input_ids[1 : L]` | `mask[1 : L]` |

The final row $t = L - 1$ has no ground-truth next token inside the sequence, so it contributes to same-row distribution metrics under `mask[L - 1]` and is excluded from shifted NLL/McNemar.

### 4. Global Percentiles (Linear Interpolation)
- Pool per-token KL values across every sequence in the suite/mask, sort globally once, and compute `p50`, `p95`, and `p99` using `torch.quantile(..., interpolation="linear")`.
- Never average per-sequence or per-batch percentiles.

### 5. Three Standard Evaluation Masks
When evaluating chat or instruction-formatted prompts, report all three masks side by side:

| Mask | What It Scores | Why It Matters |
|---|---|---|
| **`assistant_turn_mask`** | Tokens inside assistant turns. | Primary view of interactive generation fidelity. |
| **`answer_mask`** | Final user-facing answer tokens. | Isolates fidelity on user-visible output spans. |
| **`all_tokens`** | Every token in the sequence, including user prompts and chat-template headers. | Strictest end-to-end check; prompt and template transitions often inflate `all_tokens` KLD relative to `assistant_turn_mask`. |

### 6. Broad Evaluation Coverage
Evaluate across clean, held-out suites covering:
- **Short prose** (~1K–2K tokens) for a fast, low-variance baseline check.
- **Long context** (16K+ tokens) to catch degradation that only appears at longer sequence lengths.
- **Multi-domain prompts** (code, math, science/QA, instruction following, narrative prose, multilingual) so regressions in one domain are not masked by averages.

---

## Illustrative Score Bands & What Each Means

The bands below are **illustrative guidelines** for reading **`assistant_turn_mask`** scores (float64, full vocabulary) on general-purpose LLMs. Exact thresholds vary by model family, vocabulary size, and evaluation corpus, so always compare candidates on the exact same reference and suites.

| Illustrative Band | Top-1 Agreement | Mean KLD (nats) | Median KLD (`p50`) | Top-5 Agreement | Typical NLL Delta | Practical Interpretation |
|---|---:|---:|---:|---:|---:|---|
| **Near-Lossless** | **98.5% – 99.5%+** | **< 0.003** | **< 0.0008** | **99.98% – 100%** | **0.000 to +0.002** | Practically indistinguishable from the reference model in normal use. Greedy outputs stay aligned with the reference for long stretches. |
| **Very High Fidelity** | **97.0% – 98.5%** | **0.003 – 0.012** | **0.0008 – 0.0020** | **99.90% – 99.99%** | **+0.001 to +0.008** | Strong preservation of distribution quality. Occasional wording differences, rare substantive divergence; downstream accuracy tracks the reference closely. |
| **Good / Balanced** | **94.5% – 97.0%** | **0.012 – 0.035** | **0.0020 – 0.0060** | **99.50% – 99.90%** | **+0.008 to +0.025** | Solid mid-tier compression. Core capabilities remain intact, with mild sensitivity on high-entropy coding, math, or strict formatting tasks. |
| **Noticeable Drift** | **90.0% – 94.5%** | **0.035 – 0.090** | **0.0060 – 0.0250** | **98.50% – 99.60%** | **+0.025 to +0.080** | Usable for general tasks, but noticeably higher error rate on multi-step math, exact syntax, and long-context adherence. |
| **Severe Degradation** | **< 90.0%** | **> 0.090** | **> 0.0250** | **< 98.50%** | **> +0.080** | Substantial distribution shift. Expect frequent formatting errors, reasoning derailment, repetition, or factual drift. |

> **Mask consistency rule:** Always compare `assistant_turn_mask` to `assistant_turn_mask`, `answer_mask` to `answer_mask`, and `all_tokens` to `all_tokens`. On chat-formatted prompts, `all_tokens` KLD is typically much higher than `assistant_turn_mask` KLD due to sharp template transitions.

---

## Worked Examples (Synthetic Illustrative Data)

### Example 1 — Comparing Two Equal-Footprint Candidates

Suppose **Candidate A** and **Candidate B** occupy the same memory footprint and are evaluated against the exact same reference model (`assistant_turn_mask`, synthetic illustrative numbers):

| Suite | Candidate A (Top-1 / Mean KLD / `p50`) | Candidate B (Top-1 / Mean KLD / `p50`) | Interpretation |
|---|---|---|---|
| Short prose (`2K` tok) | **98.50%** / **0.0025** / `0.0006` | 97.60% / 0.0038 / `0.0011` | Candidate A leads by `+0.90 pp` Top-1 and `1.52×` lower mean KLD (`1.83×` lower median KLD). |
| Long context (`16K` tok) | **97.80%** / **0.0040** / `0.0012` | 97.35% / 0.0054 / `0.0017` | Candidate A holds tighter distribution fidelity at long context (`1.35×` lower KLD). |
| Multi-domain chat (`50K` tok) | **97.20%** / **0.0095** / `0.0013` | 96.85% / 0.0112 / `0.0018` | Consistent improvement across diverse prompts. |

**Takeaway:** Candidate A dominates on every suite across both Top-1 and KLD.

### Example 2 — Reading Mean KLD Together With `p50` and `p99`

Suppose two domains in a report show:
- **General prose:** Top-1 = `97.4%`, `kl_mean = 0.009`, `kl_p50 = 0.0012`, `kl_p99 = 0.07` → **Well-behaved.** Typical tokens (`p50`) and tail tokens (`p99`) are both tightly controlled.
- **Code:** Top-1 = `96.1%`, `kl_mean = 0.075`, `kl_p50 = 0.0008`, `kl_p99 = 1.95` → **Tail-heavy error.** Median token error (`0.0008`) is tiny, meaning the high mean (`0.075`) comes from `< 1%` of tokens with large divergence. Reporting `p50`, `p95`, and `p99` exposes this immediately whereas mean KLD alone hides it.

### Example 3 — Reading `nll_delta` and McNemar Together

- A near-zero or negative `nll_delta` (`student_nll <= teacher_nll`) with a non-significant McNemar `p_value` (e.g., `p > 0.05`) shows no statistically significant loss in ground-truth next-token accuracy.
- A positive `nll_delta` paired with a small McNemar `p_value` (e.g., `teacher_only = 250`, `student_only = 140`, `p ≈ 2.8e-8`) confirms a **statistically significant regression** in ground-truth accuracy.

---

## Common Measurement Pitfalls

1. **Computing softmax/KL in FP16 or BF16:** Underflows small probabilities and produces inaccurate or negative KL values. Always upcast to `float64`.
2. **Top-$k$ KL approximations:** Scoring only the top 64 or 100 logits ignores mass shifted into the rest of the vocabulary and understates KLD.
3. **Unshifted NLL / accuracy:** Comparing `logits[t]` to `input_ids[t]` instead of `input_ids[t + 1]` scores the wrong target token.
4. **Scoring padded vocabulary columns:** If a model pads its output projection past the real tokenizer vocabulary size, slice to `[:, :vocab_scored]` before softmax.
5. **Averaging per-chunk percentiles:** `mean(p95_chunk_i)` does not equal the global `p95`. Always pool and sort globally.
6. **Comparing across mismatched masks or references:** Never compare metrics produced on different masks, token sequences, or reference models.
7. **Reusing outdated candidate outputs:** Always ensure candidate logits correspond to the exact checkpoint being reported.

---

## Quickstart (Reference Scorer)

Requires Python 3.10+ and PyTorch (`pip install safetensors` if reading `.safetensors` files). Accepted shapes are `[L, V]` or `[1, L, V]` for logits and `[L]` or `[1, L]` for token IDs and masks.

```bash
# Score saved reference & candidate logits (.pt or .safetensors)
python score_logits.py \
  --teacher teacher_logits.safetensors \
  --student student_logits.safetensors \
  --input-ids input_ids.safetensors \
  --mask masks.safetensors \
  --mask-key assistant_turn_mask \
  --vocab-size 151936 \
  --teacher-id org/reference-model@rev \
  --student-id org/candidate-model@rev \
  --suite heldout_chat \
  --device cuda \
  --out report.json
```

Use `--teacher-key`, `--student-key`, and `--input-ids-key` whenever an input file contains multiple tensors.

### Python API

```python
import torch
from score_logits import MetricAccumulator, compare_logits

vocab_size = 151936
seq_len = 512
teacher_logits = torch.randn(seq_len, vocab_size, dtype=torch.bfloat16)
student_logits = teacher_logits + 0.02 * torch.randn_like(teacher_logits)
input_ids = torch.randint(0, vocab_size, (seq_len,), dtype=torch.long)
assistant_mask = torch.ones(seq_len, dtype=torch.bool)

res = compare_logits(
    teacher_logits,
    student_logits,
    input_ids,
    vocab_scored=vocab_size,
    chunk=128,
    device="cpu",
)

acc = MetricAccumulator()
acc.add(
    {k: v[assistant_mask] for k, v in res["same_row"].items()},
    {k: v[assistant_mask[1:]] for k, v in res["shifted"].items()},
)
summary = acc.finalize()
if summary is not None:
    print(f"Top-1: {summary['top1_agreement']*100:.2f}% | Mean KLD: {summary['kl_mean']:.6f}")
```

### Run Unit Tests

```bash
pytest -q
```

---

## Repository Layout

- `README.md` — Methodology, illustrative score bands, worked examples, pitfalls, and quickstart.
- `AGENTS.md` — Evaluation-only contract for AI agents running Top-1 & KLD measurements.
- `score_logits.py` — Standalone float64 full-vocabulary reference implementation and CLI.
- `tests/test_score_logits.py` — Unit tests covering analytical KL/TV, shift alignment, non-negative clamping, padding-column slicing, global percentiles, McNemar exact test, CLI flags, and fail-closed guards.
- `pyproject.toml` — Packaging and pytest configuration.

## License

MIT License — see `LICENSE`.
