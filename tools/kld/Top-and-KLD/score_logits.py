"""Exact float64 full-vocabulary Top-1/Top-5 Agreement and Forward KLD scorer.

Conventions enforced by this module:
- Next-token alignment: logits row ``t`` predicts ``input_ids[t + 1]``.
  * Same-row metrics (KL, TV, Top-1 agreement, Top-5 agreement) are computed on
    all ``L`` rows under ``mask[0 : L]``.
  * Shifted metrics (teacher/student NLL, perplexity, ground-truth top-1 accuracy,
    and exact two-sided McNemar test) are computed on ``logits[0 : L - 1]`` against
    ``input_ids[1 : L]`` under ``mask[1 : L]``.
- Full unpadded vocabulary: sliced to ``[:, :vocab_scored]`` before softmax.
- Float64 arithmetic throughout; non-finite logits in scored columns raise ``ValueError``.
- Global percentiles: KL quantiles (p50, p95, p99) are computed via ``torch.quantile``
  (linear interpolation) over the globally sorted per-token vector, never averaged
  across chunks.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
from collections import defaultdict
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

import torch

SCORE_SCHEMA = "top_and_kld.score_shifted_f64.v1"
ALIGNMENT = (
    "next_token_shifted: logits[t] scores ids[t+1] under mask[t+1]; "
    "same-row KL/TV/top1/top5 under mask[t]"
)
SAME_ROW_KEYS = ("kl", "tv", "top1", "top5")
SHIFTED_KEYS = ("nll_teacher", "nll_student", "teacher_correct", "student_correct")
_KL_NEG_TOL = -1e-12


def _squeeze_logits(x: torch.Tensor, label: str) -> torch.Tensor:
    if x.ndim == 3 and x.shape[0] == 1:
        return x[0]
    if x.ndim != 2:
        raise ValueError(
            f"{label} must have shape [L, V] or [1, L, V], got {tuple(x.shape)}"
        )
    return x


def _squeeze_1d(x: torch.Tensor, label: str) -> torch.Tensor:
    if x.ndim == 2 and x.shape[0] == 1:
        return x[0]
    if x.ndim != 1:
        raise ValueError(
            f"{label} must have shape [L] or [1, L], got {tuple(x.shape)}"
        )
    return x


def compare_logits(
    teacher: torch.Tensor,
    student: torch.Tensor,
    input_ids: torch.Tensor,
    *,
    vocab_scored: int | None = None,
    chunk: int = 128,
    device: str = "cpu",
) -> dict[str, dict[str, torch.Tensor]]:
    """Compute per-token float64 distribution and shifted ground-truth metrics.

    Args:
        teacher: ``[L, V]`` or ``[1, L, V]`` reference logits tensor.
        student: ``[L, V]`` or ``[1, L, V]`` candidate logits tensor.
        input_ids: ``[L]`` or ``[1, L]`` integer ground-truth token IDs.
        vocab_scored: Real unpadded vocabulary size. Defaults to ``teacher.shape[-1]``.
        chunk: Positive number of rows processed per chunk to bound peak float64 memory.
        device: ``"cpu"`` or ``"cuda"`` (or ``"cuda:N"``).

    Returns:
        Dict with ``"same_row"`` (length ``L`` float64 CPU tensors) and
        ``"shifted"`` (length ``L - 1`` float64 CPU tensors).
    """
    t_all = _squeeze_logits(teacher, "teacher")
    s_all = _squeeze_logits(student, "student")
    if t_all.shape != s_all.shape:
        raise ValueError(
            f"teacher and student must share a [L, V] shape, got "
            f"{tuple(t_all.shape)} and {tuple(s_all.shape)}"
        )
    if int(chunk) < 1:
        raise ValueError(f"chunk must be >= 1, got {chunk}")

    rows, cols = int(t_all.shape[0]), int(t_all.shape[1])
    if rows < 1:
        raise ValueError("need at least one logits row")
    v_scored = cols if vocab_scored is None else int(vocab_scored)
    if v_scored < 1 or cols < v_scored:
        raise ValueError(f"invalid vocab_scored={v_scored} for logits width {cols}")

    ids_raw = _squeeze_1d(input_ids, "input_ids")
    if ids_raw.is_floating_point() or ids_raw.dtype == torch.bool:
        raise ValueError(f"input_ids must have an integer dtype, got {ids_raw.dtype}")
    ids = ids_raw.long()
    if int(ids.numel()) != rows:
        raise ValueError(
            f"input_ids length {int(ids.numel())} must match logits rows {rows}"
        )

    target = torch.device(device)
    if target.type == "cuda" and not torch.cuda.is_available():
        raise ValueError("CUDA metric device requested but unavailable")

    same: dict[str, list[torch.Tensor]] = {k: [] for k in SAME_ROW_KEYS}
    shifted: dict[str, list[torch.Tensor]] = {k: [] for k in SHIFTED_KEYS}
    top_k = min(5, v_scored)

    for lo in range(0, rows, int(chunk)):
        hi = min(rows, lo + int(chunk))
        t = t_all[lo:hi, :v_scored].to(target, torch.float64)
        s = s_all[lo:hi, :v_scored].to(target, torch.float64)
        if not (torch.isfinite(t).all() and torch.isfinite(s).all()):
            raise ValueError("non-finite logits encountered in scored columns")

        lp = t - torch.logsumexp(t, dim=-1, keepdim=True)
        ls = s - torch.logsumexp(s, dim=-1, keepdim=True)
        p, q = lp.exp(), ls.exp()

        kl = (p * (lp - ls)).sum(-1)
        if bool((kl < _KL_NEG_TOL).any()):
            raise ValueError(f"negative KL below tolerance: min={float(kl.min()):.3e}")
        kl = kl.clamp_min(0.0)

        same["kl"].append(kl.cpu())
        same["tv"].append((0.5 * (p - q).abs().sum(-1)).cpu())

        t_arg, s_arg = t.argmax(-1), s.argmax(-1)
        same["top1"].append((t_arg == s_arg).double().cpu())
        s_topk = s.topk(top_k, dim=-1).indices
        same["top5"].append((s_topk == t_arg[:, None]).any(-1).double().cpu())

        n_shift = min(hi, rows - 1) - lo
        if n_shift > 0:
            nxt = ids[lo + 1 : lo + 1 + n_shift].to(target)
            if bool(((nxt < 0) | (nxt >= v_scored)).any()):
                raise ValueError("target token ID outside [0, vocab_scored)")
            shifted["nll_teacher"].append(
                (-lp[:n_shift].gather(1, nxt[:, None])[:, 0]).cpu()
            )
            shifted["nll_student"].append(
                (-ls[:n_shift].gather(1, nxt[:, None])[:, 0]).cpu()
            )
            shifted["teacher_correct"].append((t_arg[:n_shift] == nxt).double().cpu())
            shifted["student_correct"].append((s_arg[:n_shift] == nxt).double().cpu())

    out_same = {k: torch.cat(v).double() for k, v in same.items()}
    out_shift = {
        k: (torch.cat(v).double() if v else torch.zeros(0, dtype=torch.float64))
        for k, v in shifted.items()
    }
    return {"same_row": out_same, "shifted": out_shift}


def mcnemar_exact(
    teacher_correct: torch.Tensor,
    student_correct: torch.Tensor,
) -> dict[str, Any]:
    """Exact two-sided binomial McNemar test on paired ground-truth correctness."""
    t = teacher_correct.bool()
    s = student_correct.bool()
    teacher_only = int((t & ~s).sum())
    student_only = int((~t & s).sum())
    discordant = teacher_only + student_only
    if discordant == 0:
        p_value = 1.0
    else:
        k = min(teacher_only, student_only)
        log_terms = []
        log_nchoose = 0.0
        for i in range(k + 1):
            if i:
                log_nchoose += math.log(discordant - i + 1) - math.log(i)
            log_terms.append(log_nchoose - discordant * math.log(2.0))
        peak = max(log_terms)
        p_value = min(
            1.0,
            2.0 * math.exp(peak) * sum(math.exp(v - peak) for v in log_terms),
        )
    return {
        "discordant": discordant,
        "teacher_only": teacher_only,
        "student_only": student_only,
        "p_value_exact_two_sided": p_value,
    }


class MetricAccumulator:
    """Pools per-token metric vectors across sequences and computes exact global stats."""

    def __init__(self) -> None:
        self.same: dict[str, list[torch.Tensor]] = defaultdict(list)
        self.shifted: dict[str, list[torch.Tensor]] = defaultdict(list)

    def add(
        self,
        same: Mapping[str, torch.Tensor],
        shifted: Mapping[str, torch.Tensor] | None = None,
    ) -> None:
        for key, value in same.items():
            if value.numel() > 0:
                self.same[key].append(value.detach().cpu().double())
        for key, value in (shifted or {}).items():
            if value.numel() > 0:
                self.shifted[key].append(value.detach().cpu().double())

    def finalize(self) -> dict[str, Any] | None:
        """Return pooled float64 metrics, or ``None`` if zero tokens were added."""
        if not self.same.get("kl"):
            return None
        s = {key: torch.cat(parts).double() for key, parts in self.same.items()}
        sh = {
            key: torch.cat(parts).double()
            for key, parts in self.shifted.items()
            if parts
        }
        kl_sorted = torch.sort(s["kl"]).values
        out: dict[str, Any] = {
            "tokens": int(kl_sorted.numel()),
            "kl_mean": float(kl_sorted.mean()),
            "kl_p50": float(torch.quantile(kl_sorted, 0.50, interpolation="linear")),
            "kl_p95": float(torch.quantile(kl_sorted, 0.95, interpolation="linear")),
            "kl_p99": float(torch.quantile(kl_sorted, 0.99, interpolation="linear")),
            "tv_mean": float(s["tv"].mean()),
            "top1_agreement": float(s["top1"].mean()),
            "top5_agreement": float(s["top5"].mean()),
        }
        nll_tokens = int(sh["nll_teacher"].numel()) if "nll_teacher" in sh else 0
        out["nll_tokens"] = nll_tokens
        if nll_tokens:
            nll_t = float(sh["nll_teacher"].mean())
            nll_s = float(sh["nll_student"].mean())
            out.update(
                {
                    "teacher_nll": nll_t,
                    "student_nll": nll_s,
                    "nll_delta": nll_s - nll_t,
                    "teacher_ppl": math.exp(nll_t),
                    "student_ppl": math.exp(nll_s),
                    "teacher_top1_accuracy": float(sh["teacher_correct"].mean()),
                    "student_top1_accuracy": float(sh["student_correct"].mean()),
                    "mcnemar": mcnemar_exact(
                        sh["teacher_correct"], sh["student_correct"]
                    ),
                }
            )
        else:
            out.update(
                {
                    "teacher_nll": None,
                    "student_nll": None,
                    "nll_delta": None,
                    "teacher_ppl": None,
                    "student_ppl": None,
                    "teacher_top1_accuracy": None,
                    "student_top1_accuracy": None,
                    "mcnemar": None,
                }
            )
        return out


def _file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def _select_from_mapping(
    data: Mapping[str, torch.Tensor],
    path: Path,
    *,
    key: str | None,
    preferred_keys: Sequence[str],
) -> torch.Tensor:
    if key is not None:
        if key not in data:
            raise KeyError(
                f"key {key!r} not found in {path} (available: {sorted(data)})"
            )
        return data[key]
    if len(data) == 1:
        return next(iter(data.values()))
    matches = [k for k in preferred_keys if k in data]
    if len(matches) == 1:
        return data[matches[0]]
    raise KeyError(
        f"ambiguous multi-tensor file {path} (keys: {sorted(data)}); "
        f"pass an explicit --*-key flag"
    )


def _load_tensor(
    path: Path,
    *,
    key: str | None = None,
    preferred_keys: Sequence[str] = (),
) -> torch.Tensor:
    if path.suffix == ".safetensors":
        from safetensors.torch import load_file

        data = load_file(str(path))
        return _select_from_mapping(data, path, key=key, preferred_keys=preferred_keys)
    obj = torch.load(str(path), map_location="cpu", weights_only=True)
    if isinstance(obj, torch.Tensor):
        if key is not None:
            raise KeyError(
                f"{path} contains a single Tensor, not a mapping with key {key!r}"
            )
        return obj
    if isinstance(obj, Mapping):
        return _select_from_mapping(obj, path, key=key, preferred_keys=preferred_keys)
    raise TypeError(f"unsupported payload in {path}: {type(obj).__name__}")


def main(argv: Sequence[str] | None = None) -> None:
    ap = argparse.ArgumentParser(
        description="Compute exact float64 Top-1/Top-5 Agreement and Forward KLD."
    )
    ap.add_argument("--teacher", required=True, help="Reference logits (.pt/.safetensors)")
    ap.add_argument("--student", required=True, help="Candidate logits (.pt/.safetensors)")
    ap.add_argument(
        "--input-ids", required=True, help="Input token IDs (.pt/.safetensors)"
    )
    ap.add_argument("--teacher-key", default=None, help="Tensor key inside --teacher")
    ap.add_argument("--student-key", default=None, help="Tensor key inside --student")
    ap.add_argument("--input-ids-key", default=None, help="Tensor key inside --input-ids")
    ap.add_argument("--mask", default=None, help="Optional boolean mask (.pt/.safetensors)")
    ap.add_argument("--mask-key", default=None, help="Optional tensor key inside --mask")
    ap.add_argument("--vocab-size", type=int, default=None, help="Unpadded vocab size")
    ap.add_argument("--chunk", type=int, default=128, help="Rows per float64 chunk")
    ap.add_argument("--device", default="cpu", help="Metric device (cpu or cuda)")
    ap.add_argument("--teacher-id", default=None, help="Optional reference model ID/revision")
    ap.add_argument("--student-id", default=None, help="Optional candidate model ID/revision")
    ap.add_argument("--suite", default=None, help="Optional evaluation suite label")
    ap.add_argument("--out", default=None, help="Optional JSON output path")
    args = ap.parse_args(argv)

    t_path = Path(args.teacher)
    s_path = Path(args.student)
    ids_path = Path(args.input_ids)

    t_logits = _load_tensor(t_path, key=args.teacher_key, preferred_keys=("logits",))
    s_logits = _load_tensor(s_path, key=args.student_key, preferred_keys=("logits",))
    ids = _squeeze_1d(
        _load_tensor(
            ids_path, key=args.input_ids_key, preferred_keys=("input_ids", "tokens")
        ),
        "input_ids",
    )

    res = compare_logits(
        t_logits,
        s_logits,
        ids,
        vocab_scored=args.vocab_size,
        chunk=args.chunk,
        device=args.device,
    )

    masks: dict[str, torch.Tensor] = {
        "all_tokens": torch.ones(ids.shape[0], dtype=torch.bool)
    }
    if args.mask:
        mask_name = args.mask_key or "custom_mask"
        if mask_name == "all_tokens":
            raise ValueError(
                "--mask-key cannot be 'all_tokens' (reserved for unmasked pool)"
            )
        m_path = Path(args.mask)
        m = _squeeze_1d(
            _load_tensor(m_path, key=args.mask_key, preferred_keys=("mask",)),
            "mask",
        ).bool()
        if m.shape[0] != ids.shape[0]:
            raise ValueError(
                f"mask length {m.shape[0]} does not match input_ids length {ids.shape[0]}"
            )
        masks[mask_name] = m

    pooled: dict[str, Any] = {}
    for name, mask_vec in masks.items():
        acc = MetricAccumulator()
        acc.add(
            {k: v[mask_vec] for k, v in res["same_row"].items()},
            {k: v[mask_vec[1:]] for k, v in res["shifted"].items()},
        )
        pooled[name] = acc.finalize()

    v_scored = int(args.vocab_size or _squeeze_logits(t_logits, "teacher").shape[1])
    report = {
        "schema": SCORE_SCHEMA,
        "alignment": ALIGNMENT,
        "arithmetic": "float64",
        "quantile_interpolation": "linear",
        "vocab_scored": v_scored,
        "provenance": {
            "teacher_id": args.teacher_id,
            "student_id": args.student_id,
            "suite": args.suite,
            "teacher_sha256": _file_sha256(t_path),
            "student_sha256": _file_sha256(s_path),
            "input_ids_sha256": _file_sha256(ids_path),
            "device": args.device,
            "torch_version": torch.__version__,
        },
        "pooled": pooled,
    }
    text = json.dumps(report, indent=2) + "\n"
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(text)
    print(text, end="")


if __name__ == "__main__":
    main()
