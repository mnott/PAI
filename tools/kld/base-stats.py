#!/usr/bin/env python3
"""Teacher-distribution stats per segment from llama.cpp base files: why one segment's KLD is higher than another's.

  base-stats.py --base-dir ~/.cache/pai/strata-bench/r3/kld/base/qwen4 [--json out.json]

Per segment (rows = all scored positions, 2 chunks x 511): entropy (nats) mean/median/p90, top-1 probability mean,
top-1 minus top-2 log-prob gap mean/median and share of rows with gap < 0.5 nat (near-ties: where a small quantization
error flips top-1 and where KLD concentrates). Higher entropy / smaller gap => larger KLD and lower same-top for the same noise.
"""
import argparse, importlib.util, json, pathlib

import numpy as np

_spec = importlib.util.spec_from_file_location("score_mlx", pathlib.Path(__file__).resolve().parent / "score-mlx.py")
_m = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(_m)


def stats(lp):
    """lp: [rows, V] log-probs (float32 from the base file)."""
    lp = lp.astype(np.float64)
    p = np.exp(lp)
    p /= p.sum(1, keepdims=True)  # clipped tail: renormalise
    ent = -(p * np.log(np.clip(p, 1e-300, None))).sum(1)
    s = np.sort(lp, axis=1)[:, -2:]
    gap = s[:, 1] - s[:, 0]
    return {"rows": int(lp.shape[0]), "entropy_mean": float(ent.mean()), "entropy_median": float(np.median(ent)),
            "entropy_p90": float(np.percentile(ent, 90)), "top1_p_mean": float(np.exp(s[:, 1]).mean()),
            "gap_mean": float(gap.mean()), "gap_median": float(np.median(gap)), "gap_lt_0.5_share": float((gap < 0.5).mean())}


if __name__ == "__main__":
    ap = argparse.ArgumentParser(); ap.add_argument("--base-dir", required=True); ap.add_argument("--json")
    a = ap.parse_args(); res = {}
    for f in sorted(pathlib.Path(a.base_dir).glob("*.base")):
        _, lg = _m.read_base(f)
        res[f.stem] = stats(lg.reshape(-1, lg.shape[-1]))
        print(f.stem, json.dumps(res[f.stem]), flush=True)
    if a.json: pathlib.Path(a.json).write_text(json.dumps(res, indent=2) + "\n")
