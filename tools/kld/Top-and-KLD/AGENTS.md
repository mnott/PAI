# AGENTS.md — Top-1 Agreement & Forward KLD Evaluation Contract

This repository defines a standalone, evaluation-only specification and reference scorer for measuring **Top-1 / Top-5 Agreement** and **Forward KL Divergence (KLD)** between a reference language model (teacher) and a compressed or quantized candidate model (student).

## 1. Scope

- This repository covers **measurement and reporting only** (comparing saved or streamed logits from a reference model and one or more candidate models).
- Do not modify model weights or tune candidate parameters on evaluation suites.

## 2. Non-Negotiable Measurement Invariants

1. **Exact same reference model, tokens, and masks.**
   - Every comparison must score all candidates against the **exact same reference (teacher) logits**, produced on the **exact same token sequences**, under the **exact same boolean masks**.
   - Never compare metrics collected against different reference checkpoints, tokenizers, sequence lengths, or masks.
   - Never use another compressed/quantized model as the reference teacher.
2. **Float64 full-vocabulary arithmetic.**
   - Upcast both reference and candidate logits to `torch.float64` before `logsumexp`, softmax, KL, TV, or NLL.
   - Score the full real vocabulary `[:, :vocab_scored]`. Never use top-k truncated softmax approximations.
   - If the model pads output logits beyond the real vocabulary size, slice to `[:, :vocab_scored]` before softmax.
   - Fail closed immediately if any logit is `NaN` or `Inf`.
3. **Strict next-token alignment.**
   - Logits row `t` predicts `input_ids[t + 1]`.
   - Same-row distribution metrics (`kl`, `tv`, `top1`, `top5`) score all `L` rows under `mask[0 : L]`.
   - Shifted ground-truth metrics (`nll_teacher`, `nll_student`, `teacher_correct`, `student_correct`, `mcnemar`) score rows `0 .. L - 2` against `input_ids[1 : L]` under `mask[1 : L]`.
4. **Global percentiles only.**
   - Pool all per-token KL values across every sequence in a suite/mask first, sort globally once, and compute `kl_p50`, `kl_p95`, and `kl_p99`. Never average per-sequence or per-chunk percentiles.
5. **Fresh candidate logits.**
   - Never reuse cached candidate logits after replacing or updating a candidate checkpoint. Verify candidate logit files correspond to the exact checkpoint being reported.
6. **Zero fabricated numbers.**
   - Every reported metric must come directly from an actual execution and saved JSON report. Never estimate, interpolate, or copy metrics from an earlier run.

## 3. Standard Masks to Report

When evaluating chat or instruction-formatted sequences, report all three masks side by side:

- `assistant_turn_mask` — tokens inside assistant responses (primary view for generation fidelity).
- `answer_mask` — final user-facing answer tokens.
- `all_tokens` — every token in the sequence, including prompts and chat-template headers.

Never compare one model's `assistant_turn_mask` score to another model's `all_tokens` score, and never cherry-pick a single favorable subset while omitting regressions elsewhere.

## 4. Required Reporting Format

Every evaluation summary produced by an agent must state:

- Reference model ID and revision.
- Candidate model ID(s), revision, and serialized footprint (bytes / GiB and average bits per weight if applicable).
- Precision and vocabulary size scored (`float64`, `vocab_scored`).
- Suite names, token counts, and masks evaluated.
- Any regressions listed first, followed by full per-suite metrics (`top1_agreement`, `top5_agreement`, `kl_mean`, `kl_p50`, `kl_p95`, `kl_p99`, `tv_mean`, `nll_delta`, `mcnemar`).
- Location of the raw JSON output file.

## 5. Verification Before Committing Changes

```bash
python -m compileall -q score_logits.py tests
pytest -q
```
