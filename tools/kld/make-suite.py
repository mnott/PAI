#!/usr/bin/env python3
"""Build the KLD suite: prose, python code, agent-style chat turn; same token IDs for every weight format.

Design: llama-perplexity needs >= 2*n_ctx tokens, so n_ctx=1024 (-c 1024) and every segment has >= 2048 tokens.
llama.cpp then runs n_chunk = tokens//1024 = 2 independent chunks (the tail beyond 2048 is ignored), each chunk with
BOS forced at its first position, and scores positions 512..1022 of each chunk (511 tokens) = 1022 scored tokens per
segment, 3066 over the three segments.
Texts are tokenized once with llama-tokenize against one GGUF of the family (vocab only matters), the first
N_CHUNK*N_CTX = 2048 ids of each segment are stored in ids-<family>.json. llama-perplexity gets the .txt (it tokenizes
the same way: BOS added, special tokens not parsed); MLX/Strata get the ids.

  make-suite.py --family qwen4 --vocab-gguf <any qwen4 .gguf> [--out DIR] [--hard codeeval-hard.jsonl]
"""
import argparse, json, pathlib, subprocess, sys

N_CTX = 1024
N_CHUNK = 2
NEED = N_CTX * N_CHUNK  # llama-perplexity: tokens >= 2*n_ctx
HERE = pathlib.Path(__file__).resolve().parent


def tokenize(tok_bin, gguf, path):
    r = subprocess.run([tok_bin, "-m", str(gguf), "-f", str(path), "--ids", "--no-escape", "--no-parse-special", "--log-disable"],
                       capture_output=True, text=True)
    if r.returncode:
        sys.exit(f"{tok_bin} failed (arch support? use the llama.cpp build that runs the model):\n{r.stderr[-800:]}")
    out = r.stdout.strip()
    return json.loads(out[out.index("["):])


def agent_text(hard, target_chars):
    sysmsg = ("<|im_start|>system\nYou are a coding agent. Tools: Read(path), Write(path, content). "
              "Call one tool per turn, then give the final answer.<|im_end|>\n")
    parts = [sysmsg]
    rows = [json.loads(l) for l in pathlib.Path(hard).read_text().splitlines() if l.strip()]
    for r in rows:
        parts.append(f"<|im_start|>user\n{r['prompt']}<|im_end|>\n")
        parts.append("<|im_start|>assistant\n<tool_call>\n{\"name\": \"Write\", \"arguments\": {\"path\": \"solution.py\", "
                     f"\"content\": \"def {r['entry']}(*args):\\n    raise NotImplementedError\\n\"}}}}\n</tool_call><|im_end|>\n")
        parts.append("<|im_start|>user\n<tool_response>\nok\n</tool_response><|im_end|>\n")
        if sum(map(len, parts)) >= target_chars:
            break
    return "".join(parts)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--family", required=True)
    ap.add_argument("--vocab-gguf", required=True)
    ap.add_argument("--out", default=str(pathlib.Path.home() / ".cache/pai/strata-bench/r3/kld/suite"))
    ap.add_argument("--tokenize-bin", default="llama-tokenize")
    ap.add_argument("--prose", default=str(HERE.parent.parent / "README.md"))
    ap.add_argument("--code", default=str(HERE / "Top-and-KLD" / "score_logits.py"))
    ap.add_argument("--hard", default=str(pathlib.Path.home() / ".cache/pai/strata-bench/codeeval-hard.jsonl"))
    a = ap.parse_args()
    out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)
    srcs = {"prose": pathlib.Path(a.prose).read_text(), "code": pathlib.Path(a.code).read_text(),
            "agent": None}
    ids = {"n_ctx": N_CTX, "n_chunk": N_CHUNK, "family": a.family, "segments": {}}
    for name, text in srcs.items():
        chars = 8000
        while True:  # smallest text with tokens >= 2*N_CTX (llama-perplexity requirement); it then scores N_CHUNK=2 chunks
            t = agent_text(a.hard, chars) if name == "agent" else text[:chars]
            p = out / f"{name}.txt"; p.write_text(t)
            toks = tokenize(a.tokenize_bin, a.vocab_gguf, p)
            if len(toks) >= NEED or (name != "agent" and chars >= len(text)):
                break
            chars = int(chars * 1.15)
        if len(toks) < NEED:
            sys.exit(f"{name}: source too short ({len(toks)} tokens < {NEED})")
        ids["segments"][name] = toks[:NEED]
        print(f"{name}: {len(toks)} tokens (>= {NEED}, {N_CHUNK} chunks of {N_CTX}, "
              f"{N_CHUNK * (N_CTX - 1 - N_CTX // 2)} scored) -> {p}")
    (out / f"ids-{a.family}.json").write_text(json.dumps(ids))
    print(f"ids -> {out}/ids-{a.family}.json")


if __name__ == "__main__":
    main()
