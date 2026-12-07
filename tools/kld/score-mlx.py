#!/usr/bin/env python3
"""Top-and-KLD scoring of a student (MLX or Strata) against the llama.cpp BF16 base file. No model needed to score.

  score-mlx.py mlx-dump --model DIR --ids ids-qwen4.json --out DIR      (Metal + oMLX python; loads via oMLX qwen4_exp code)
  score-mlx.py score --base-dir base/qwen4 --ids ids-qwen4.json --student DIR --label oQ4e-mtp --out report.json
  score-mlx.py ids-from-base --base-dir base/qwen4 --ids ids-qwen4.json --out ids-fixed.json   (CPU)
  score-mlx.py selftest                                                  (synthetic base file round trip, CPU)

Design: n_ctx=1024, n_chunk=2 per segment (ids hold 2048 tokens). llama-perplexity (-c 1024) runs each chunk
independently (BOS forced at its first position where the vocab has one) and scores positions first..n_ctx-2 (first = n_ctx//2 = 512),
so L = n_ctx-1-first = 511 rows per chunk, 1022 per segment; row r of chunk c = logits after consuming token
c*n_ctx+first+r (predicting the next one). Student dir holds <seg>.npy ([n_chunk*L,V] float32, chunks concatenated) or
<seg>.c<k>.strata per chunk (Strata `generate --dump-logits` run on that chunk with BOS first: int32 n_vocab,
int32 n_rows, then n_rows x n_vocab float32, one row per position from 0; the window is sliced here).

Teacher caveat: the base file is llama.cpp's 16-bit format (per-row scale/min, logits clipped to max-16 nats), so the
teacher is the BF16 model's full-vocabulary distribution to ~2.4e-4 per logit, not float64-exact logits. All
Top-and-KLD arithmetic after decoding is float64.
"""
import argparse, json, pathlib, struct, sys
import numpy as np

_HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE / "Top-and-KLD"))


def read_base(path):
    """llama.cpp --kl-divergence-base file -> (tokens [n_chunk,n_ctx], logits [n_chunk, L, V] float32 as log-probs)."""
    with open(path, "rb") as f:
        assert f.read(8) == b"_logits_", "not a llama.cpp logits file"
        n_ctx, n_vocab, n_chunk = struct.unpack("<3i", f.read(12))
        toks = np.frombuffer(f.read(4 * n_ctx * n_chunk), dtype="<i4").reshape(n_chunk, n_ctx)
        first = n_ctx // 2
        rows = n_ctx - 1 - first
        nv = 2 * ((n_vocab + 1) // 2) + 4
        out = np.empty((n_chunk, rows, n_vocab), np.float32)
        for c in range(n_chunk):
            raw = np.frombuffer(f.read(2 * nv * rows), dtype="<u2").reshape(rows, nv)
            sm = raw[:, :4].copy().view("<f4")  # scale, min_log_prob
            out[c] = raw[:, 4:4 + n_vocab].astype(np.float32) * sm[:, :1] + sm[:, 1:2]
        assert f.read(1) == b"", "trailing bytes: format assumption wrong"
    return toks, out


def chunk_inputs(toks, n_ctx, bos=None):
    """Per-chunk model input. The ids hold the tokenizer's own output, so chunk 0 already starts as the tokenizer made it.
    A chunk-first slot is overwritten only when the family has a BOS (ids["bos"], what llama.cpp forces at each chunk
    start); models without a BOS (Qwen4: tokenizer adds none) keep the raw ids, never a substituted token."""
    out = []
    for c in range(len(toks) // n_ctx):
        ch = list(toks[c * n_ctx:(c + 1) * n_ctx])
        if bos is not None: ch[0] = bos
        out.append(ch)
    return out


def expected_tokens(toks, n_ctx, bos=None):
    """Tokens llama.cpp evaluated, as the ids file implies them: ids with the chunk-first slot replaced by BOS only when
    the family has one (chunk_inputs rule). Qwen4 has none, so this is the raw ids; every position is compared."""
    return np.array([x for ch in chunk_inputs(toks, n_ctx, bos) for x in ch], dtype=np.int64)


def check_tokens(seg, bt, toks, n_ctx, bos=None):
    exp = expected_tokens(toks, n_ctx, bos); got = bt.reshape(-1).astype(np.int64)
    if exp.shape != got.shape or (exp != got).any():
        d = np.nonzero(exp[:got.size] != got[:exp.size])[0]
        lines = [f"  pos {i} (chunk {i // n_ctx}+{i % n_ctx}): base(llama.cpp scored) {got[i]} vs ids {exp[i]}" for i in d[:8]]
        raise SystemExit(f"{seg}: base tokens differ from ids file at {len(d)} of {exp.size} positions:\n" + "\n".join(lines) +
                         "\n  cause seen: llama-tokenize unescaped literal \\n in the text (make-suite now passes --no-escape);"
                         " regenerate ids with `ids-from-base` or make-suite, then redo mlx-dump from them")


def read_student(d, seg, n_vocab, first, rows, n_chunk):
    d = pathlib.Path(d)
    if (d / f"{seg}.npy").exists():
        a = np.load(d / f"{seg}.npy")
        assert a.shape[0] == n_chunk * rows, f"{seg}.npy: {a.shape[0]} rows, expected {n_chunk * rows}"
        return a
    return np.concatenate([read_strata(d / f"{seg}.c{k}.strata", n_vocab, first, rows) for k in range(n_chunk)])


def read_strata(p, n_vocab, first, rows):
    with open(p, "rb") as f:
        nv, nr = struct.unpack("<2i", f.read(8))
        assert nv >= n_vocab
        m = np.memmap(p, dtype="<f4", mode="r", offset=8, shape=(nr, nv))
    return np.asarray(m[first:first + rows, :n_vocab])


def check_student_tokens(d, seg, bt):
    """mlx-dump records the tokens it fed (<seg>.tokens.npy); they must be exactly what llama.cpp scored."""
    p = pathlib.Path(d) / f"{seg}.tokens.npy"
    if p.exists() and not np.array_equal(np.load(p).reshape(-1), bt.reshape(-1)):
        raise SystemExit(f"{seg}: student was fed different tokens than llama.cpp scored ({p}); redo mlx-dump")


def ids_from_base(a):
    """Write an ids json whose tokens are exactly the ones in the base files (the ground truth llama.cpp evaluated)."""
    ids = json.loads(pathlib.Path(a.ids).read_text()); n_ctx = ids["n_ctx"]
    for seg in ids["segments"]:
        bt, _ = read_base(pathlib.Path(a.base_dir) / f"{seg}.base")
        new = bt.reshape(-1).tolist(); n = sum(x != y for x, y in zip(new, ids["segments"][seg]))
        print(f"{seg}: {n} of {len(new)} ids replaced by base tokens"); ids["segments"][seg] = new
    pathlib.Path(a.out).write_text(json.dumps(ids)); print("->", a.out)


def score(a):
    import torch
    from score_logits import compare_logits, MetricAccumulator
    ids = json.loads(pathlib.Path(a.ids).read_text())
    n_ctx = ids["n_ctx"]; first = n_ctx // 2
    tot = MetricAccumulator(); per = {}
    for seg, toks in ids["segments"].items():
        if a.segments and seg not in a.segments.split(","): continue
        bt, base = read_base(pathlib.Path(a.base_dir) / f"{seg}.base")
        nch = len(toks) // n_ctx
        assert len(toks) == nch * n_ctx and bt.shape == (nch, n_ctx), f"{seg}: {bt.shape} chunks vs ids {len(toks)}"
        check_tokens(seg, bt, toks, n_ctx, ids.get("bos"))
        check_student_tokens(a.student, seg, bt)
        L = base.shape[1]
        t = torch.from_numpy(base.reshape(nch * L, -1))
        s = torch.from_numpy(read_student(a.student, seg, t.shape[1], first, L, nch))
        # row r of chunk c sits at position first+r; wid = token at that position (shifted NLL pairs row r with next token)
        wid = torch.tensor([x for c in range(nch) for x in toks[c * n_ctx + first:c * n_ctx + first + L]], dtype=torch.long)
        res = compare_logits(t, s, wid, chunk=64)
        acc = MetricAccumulator(); acc.add(res["same_row"], res["shifted"]); per[seg] = acc.finalize()
        tot.add(res["same_row"], res["shifted"])
    rep = {"label": a.label, "pooled": tot.finalize(), "per_segment": per,
           "note": "teacher = llama.cpp 16-bit base file (logits clipped at max-16), math float64"}
    txt = json.dumps(rep, indent=2)
    if a.out: pathlib.Path(a.out).write_text(txt + "\n")
    print(txt)


def load_qwen4_exp(model_dir):
    """Load through oMLX's own path: its vendored mlx_vlm.models.qwen4_exp code (config model_type qwen4_moe is not in
    mlx_lm/mlx_vlm; oMLX's compat patch registers qwen4_moe -> qwen4_exp) with the sanitize-on-load fix oMLX applies."""
    from omlx.patches.mlx_vlm_qwen4_exp_compat import apply_mlx_vlm_qwen4_exp_compat_patch
    from omlx.patches.mlx_vlm_qwen4_exp_compat.ple_load_resources import ple_load_resources
    from omlx.engine.vlm import _force_qwen4_exp_sanitize_on_load
    from mlx_vlm.utils import load_model
    apply_mlx_vlm_qwen4_exp_compat_patch()
    model_dir = pathlib.Path(model_dir)
    with ple_load_resources(), _force_qwen4_exp_sanitize_on_load(model_dir):
        return load_model(model_dir, lazy=True, trust_remote_code=True)


def mlx_dump(a):
    import mlx.core as mx
    model = load_qwen4_exp(a.model)
    ids = json.loads(pathlib.Path(a.ids).read_text()); first = ids["n_ctx"] // 2
    out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)
    for seg, toks in ids["segments"].items():
        rows = []
        if a.base_dir:  # feed exactly what llama.cpp evaluated
            bt, _ = read_base(pathlib.Path(a.base_dir) / f"{seg}.base"); toks = bt.reshape(-1).tolist()
        np.save(out / f"{seg}.tokens.npy", np.array(toks, dtype=np.int64))
        for ch in chunk_inputs(toks, ids["n_ctx"], None if a.base_dir else ids.get("bos")):  # independent chunk passes, no cache
            o = model(mx.array(ch)[None])  # one full-context pass, text only
            lg = (getattr(o, "logits", o)).astype(mx.float32)
            mx.eval(lg)
            rows.append(np.array(lg[0, first:ids["n_ctx"] - 1]))
        np.save(out / f"{seg}.npy", np.concatenate(rows))
        print(seg, "ok", flush=True)


def selftest(_):
    import tempfile, torch
    n_ctx, V, rng = 16, 11, np.random.default_rng(0)
    first = n_ctx // 2; rows = n_ctx - 1 - first
    nch = 2
    toks = rng.integers(0, V, n_ctx * nch).astype("<i4")
    lg = rng.normal(size=(nch, rows, V)).astype(np.float32) * 3
    nv = 2 * ((V + 1) // 2) + 4
    with tempfile.TemporaryDirectory() as td:
        p = pathlib.Path(td) / "x.base"
        buf = bytearray(b"_logits_" + struct.pack("<3i", n_ctx, V, nch) + toks.tobytes())
        for r in range(nch * rows):
            x = lg[r // rows, r % rows]; mx_, mn = x.max(), max(x.min(), x.max() - 16)
            lse = np.log(np.exp(x - mx_).sum()) + mx_
            scale = (mx_ - mn) / 65535.0
            q = np.clip(np.rint((x - mn) / scale), 0, 65535).astype("<u2")
            rec = np.zeros(nv, "<u2"); rec[:4] = np.frombuffer(struct.pack("<2f", scale, mn - lse), "<u2"); rec[4:4 + V] = q
            buf += rec.tobytes()
        p.write_bytes(bytes(buf))
        t, base = read_base(p)
        m = lg.max(2, keepdims=True)
        lp = lg - (np.log(np.exp(lg - m).sum(2, keepdims=True)) + m)
        assert t.shape == (nch, n_ctx) and base.shape == (nch, rows, V)
        err = np.abs(base - lp).max()
        assert err < 1e-3, err
        from score_logits import compare_logits
        r = compare_logits(torch.from_numpy(base.reshape(nch * rows, V)), torch.from_numpy(base.reshape(nch * rows, V)),
                           torch.tensor(np.concatenate([toks[c * n_ctx + first:c * n_ctx + first + rows] for c in range(nch)]).astype(np.int64)))
        tl = toks.tolist()
        assert chunk_inputs(tl, n_ctx)[1] == tl[n_ctx:], "no ids.bos: chunk must stay untouched"
        assert chunk_inputs(tl, n_ctx, 7)[1][0] == 7 and chunk_inputs(tl, n_ctx, 7)[1][1:] == tl[n_ctx + 1:]
        import ast; ast.parse(pathlib.Path(__file__).read_text())  # load_qwen4_exp needs Metal + oMLX python: syntax only
        assert float(r["same_row"]["kl"].abs().max()) == 0.0 and bool(r["same_row"]["top1"].all())
    print(f"selftest ok (max dequant err {err:.2e})")


if __name__ == "__main__":
    ap = argparse.ArgumentParser(); sp = ap.add_subparsers(dest="cmd", required=True)
    s = sp.add_parser("score"); s.set_defaults(f=score)
    for k in ("--base-dir", "--ids", "--student", "--label"): s.add_argument(k, required=True)
    s.add_argument("--out"); s.add_argument("--segments", help="comma list, default all")
    m = sp.add_parser("mlx-dump"); m.set_defaults(f=mlx_dump)
    for k in ("--model", "--ids", "--out"): m.add_argument(k, required=True)
    m.add_argument("--base-dir", help="feed the tokens stored in the llama.cpp base files instead of the ids file")
    i = sp.add_parser("ids-from-base"); i.set_defaults(f=ids_from_base)
    for k in ("--base-dir", "--ids", "--out"): i.add_argument(k, required=True)
    sp.add_parser("selftest").set_defaults(f=selftest)
    a = ap.parse_args(); a.f(a)
