from __future__ import annotations

import json
import math
from pathlib import Path
import pytest
import torch

from score_logits import MetricAccumulator, compare_logits, main, mcnemar_exact


def test_identical_logits_zero_kl_and_full_agreement() -> None:
    torch.manual_seed(0)
    logits = torch.randn(32, 64, dtype=torch.float32)
    ids = torch.randint(0, 64, (32,), dtype=torch.long)

    res = compare_logits(logits, logits.clone(), ids, vocab_scored=64)
    acc = MetricAccumulator()
    acc.add(res["same_row"], res["shifted"])
    out = acc.finalize()

    assert out is not None
    assert out["tokens"] == 32
    assert out["nll_tokens"] == 31
    assert out["top1_agreement"] == 1.0
    assert out["top5_agreement"] == 1.0
    assert out["kl_mean"] == 0.0
    assert abs(out["tv_mean"]) < 1e-14
    assert abs(out["nll_delta"]) < 1e-14
    assert out["mcnemar"]["discordant"] == 0
    assert out["mcnemar"]["p_value_exact_two_sided"] == 1.0


def test_near_identical_logits_never_produce_negative_kl() -> None:
    torch.manual_seed(42)
    teacher = torch.randn(200, 128, dtype=torch.float32)
    student = teacher + torch.randn_like(teacher) * 1e-7
    ids = torch.randint(0, 128, (200,), dtype=torch.long)

    res = compare_logits(teacher, student, ids, vocab_scored=128)
    assert float(res["same_row"]["kl"].min()) >= 0.0


def test_analytical_kl_tv_and_shifted_alignment() -> None:
    p = torch.tensor([0.75, 0.25], dtype=torch.float64)
    q = torch.tensor([0.25, 0.75], dtype=torch.float64)
    teacher = torch.stack([p.log(), q.log()])
    student = torch.stack([q.log(), q.log()])
    ids = torch.tensor([1, 0], dtype=torch.long)

    res = compare_logits(teacher, student, ids, vocab_scored=2)
    expected_kl0 = float((p * (p.log() - q.log())).sum())
    expected_tv0 = float(0.5 * (p - q).abs().sum())

    assert math.isclose(float(res["same_row"]["kl"][0]), expected_kl0, rel_tol=1e-12)
    assert math.isclose(float(res["same_row"]["kl"][1]), 0.0, abs_tol=1e-14)
    assert math.isclose(float(res["same_row"]["tv"][0]), expected_tv0, rel_tol=1e-12)
    assert float(res["same_row"]["top1"][0]) == 0.0
    assert float(res["same_row"]["top1"][1]) == 1.0

    assert res["shifted"]["nll_teacher"].numel() == 1
    assert math.isclose(
        float(res["shifted"]["nll_teacher"][0]), -math.log(0.75), rel_tol=1e-12
    )
    assert math.isclose(
        float(res["shifted"]["nll_student"][0]), -math.log(0.25), rel_tol=1e-12
    )
    assert float(res["shifted"]["teacher_correct"][0]) == 1.0
    assert float(res["shifted"]["student_correct"][0]) == 0.0


def test_vocab_slicing_ignores_dead_padding_columns() -> None:
    torch.manual_seed(7)
    real_t = torch.randn(8, 16)
    real_s = real_t.clone()
    pad_t = torch.full((8, 16), float("nan"))
    pad_s = torch.full((8, 16), 100.0)
    teacher = torch.cat([real_t, pad_t], dim=-1)
    student = torch.cat([real_s, pad_s], dim=-1)
    ids = torch.randint(0, 16, (8,))

    res = compare_logits(teacher, student, ids, vocab_scored=16)
    assert float(res["same_row"]["kl"].abs().max()) == 0.0
    assert float(res["same_row"]["top1"].mean()) == 1.0


def test_global_percentiles_not_averaged_per_chunk() -> None:
    acc = MetricAccumulator()
    for val in (0.0, 1.0):
        vec = torch.full((100,), val, dtype=torch.float64)
        acc.add({"kl": vec, "tv": vec, "top1": vec, "top5": vec})
    out = acc.finalize()
    assert out is not None
    assert math.isclose(out["kl_p50"], 0.5, abs_tol=1e-12)
    assert math.isclose(out["kl_p95"], 1.0, abs_tol=1e-12)
    assert math.isclose(out["kl_p99"], 1.0, abs_tol=1e-12)


def test_mcnemar_exact_known_binomial_case() -> None:
    t = torch.tensor([True] * 10 + [True] * 5)
    s = torch.tensor([False] * 10 + [True] * 5)
    m = mcnemar_exact(t, s)
    assert m["teacher_only"] == 10
    assert m["student_only"] == 0
    assert m["discordant"] == 10
    assert math.isclose(m["p_value_exact_two_sided"], 2.0 / 1024.0, rel_tol=1e-12)


def test_single_token_sequence_and_empty_mask() -> None:
    t = torch.randn(1, 16)
    s = torch.randn(1, 16)
    ids = torch.tensor([3], dtype=torch.long)
    res = compare_logits(t, s, ids, vocab_scored=16)
    assert res["same_row"]["kl"].numel() == 1
    assert res["shifted"]["nll_teacher"].numel() == 0

    acc = MetricAccumulator()
    acc.add(res["same_row"], res["shifted"])
    out = acc.finalize()
    assert out is not None
    assert out["tokens"] == 1
    assert out["nll_tokens"] == 0
    assert out["nll_delta"] is None

    empty_acc = MetricAccumulator()
    empty_mask = torch.zeros(1, dtype=torch.bool)
    empty_acc.add({k: v[empty_mask] for k, v in res["same_row"].items()})
    assert empty_acc.finalize() is None


def test_chunk_invariance_and_singleton_batch_dim() -> None:
    torch.manual_seed(11)
    t = torch.randn(1, 25, 32)
    s = t + 0.1 * torch.randn(1, 25, 32)
    ids = torch.randint(0, 32, (1, 25))
    r1 = compare_logits(t, s, ids, vocab_scored=32, chunk=4)
    r2 = compare_logits(t[0], s[0], ids[0], vocab_scored=32, chunk=64)
    for k in r1["same_row"]:
        assert torch.allclose(r1["same_row"][k], r2["same_row"][k], atol=0.0, rtol=0.0)


def test_validation_guards_fail_closed() -> None:
    t = torch.zeros(4, 8)
    s = torch.zeros(4, 8)
    ids = torch.zeros(4, dtype=torch.long)

    s_nan = s.clone()
    s_nan[2, 3] = float("nan")
    with pytest.raises(ValueError, match="non-finite"):
        compare_logits(t, s_nan, ids, vocab_scored=8)

    t_inf = t.clone()
    t_inf[0, 1] = float("inf")
    with pytest.raises(ValueError, match="non-finite"):
        compare_logits(t_inf, s, ids, vocab_scored=8)

    with pytest.raises(ValueError, match="chunk"):
        compare_logits(t, s, ids, vocab_scored=8, chunk=0)

    with pytest.raises(ValueError, match="integer dtype"):
        compare_logits(t, s, torch.zeros(4, dtype=torch.float32), vocab_scored=8)


def test_cli_end_to_end_with_batch_dim_and_multikey_file(tmp_path: Path) -> None:
    torch.manual_seed(99)
    t = torch.randn(1, 12, 32, dtype=torch.float16)
    s = t.clone()
    ids = torch.randint(0, 32, (1, 12), dtype=torch.long)
    mask = torch.tensor([False, False] + [True] * 10, dtype=torch.bool)

    t_file = tmp_path / "teacher.pt"
    s_file = tmp_path / "student.pt"
    bundle = tmp_path / "bundle.pt"
    out_file = tmp_path / "report.json"

    torch.save({"logits": t}, t_file)
    torch.save(s, s_file)
    torch.save({"logits": t, "input_ids": ids, "assistant_turn_mask": mask}, bundle)

    main(
        [
            "--teacher",
            str(t_file),
            "--student",
            str(s_file),
            "--input-ids",
            str(bundle),
            "--mask",
            str(bundle),
            "--mask-key",
            "assistant_turn_mask",
            "--vocab-size",
            "32",
            "--teacher-id",
            "ref-model@rev1",
            "--student-id",
            "cand-model@rev1",
            "--suite",
            "smoke",
            "--out",
            str(out_file),
        ]
    )

    rep = json.loads(out_file.read_text())
    assert rep["provenance"]["teacher_id"] == "ref-model@rev1"
    assert rep["provenance"]["student_id"] == "cand-model@rev1"
    assert len(rep["provenance"]["teacher_sha256"]) == 64
    assert rep["pooled"]["all_tokens"]["tokens"] == 12
    assert rep["pooled"]["assistant_turn_mask"]["tokens"] == 10
    assert rep["pooled"]["assistant_turn_mask"]["top1_agreement"] == 1.0
    assert rep["pooled"]["assistant_turn_mask"]["kl_mean"] == 0.0
