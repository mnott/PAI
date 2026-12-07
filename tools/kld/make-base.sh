#!/usr/bin/env bash
# Reference ("base") logits file per segment with llama.cpp: GPU/CPU job, run by the operator in the freeze window.
#   make-base.sh FAMILY BF16_GGUF_FIRST_SHARD [OUTDIR]
# Env: LLAMA_BIN (dir with llama-perplexity; default ~/llama.cpp-qwen4/build/bin, else PATH)
#      NGL (gpu layers, default 99; Qwen4 BF16 is ~111 GB and exceeds the default Metal wired limit on 128 GB:
#           use NGL=0 (CPU, mmap streams from SSD) or raise iogpu.wired_limit_mb yourself, or point at a Q8_0/UD-Q8_K_XL
#           GGUF and label the reference as such)
#      SUITE (dir from make-suite.py), THREADS
# -c 1024: llama-perplexity needs >= 2*n_ctx tokens; each segment has >= 2048 -> 2 chunks, each scores positions 512..1022
# (511 tokens) = 1022 scored tokens per segment. Fails (non-zero) on llama-perplexity error, 'E perplexity:' or a base file < 1 MB.
set -euo pipefail
FAM="$1"; REF="$2"
ROOT="$HOME/.cache/pai/strata-bench/r3/kld"
OUT="${3:-$ROOT/base/$FAM}"; SUITE="${SUITE:-$ROOT/suite}"
LB="${LLAMA_BIN:-$HOME/llama.cpp-qwen4/build/bin}"; [ -x "$LB/llama-perplexity" ] || LB="$(dirname "$(command -v llama-perplexity)")"
mkdir -p "$OUT"
for seg in prose code agent; do
  if [ -f "$OUT/$seg.base" ] && [ "$(wc -c < "$OUT/$seg.base")" -ge 1048576 ]; then echo "have $OUT/$seg.base"; continue; fi
  rm -f "$OUT/$seg.base.tmp"
  rc=0
  "$LB/llama-perplexity" -m "$REF" -f "$SUITE/$seg.txt" -c 1024 -b 1024 -ub 512 -ngl "${NGL:-99}" \
    ${THREADS:+-t $THREADS} --kl-divergence-base "$OUT/$seg.base.tmp" > "$OUT/$seg.base.log" 2>&1 || rc=$?
  tail -3 "$OUT/$seg.base.log"
  if [ "$rc" -ne 0 ] || grep -q "E perplexity:" "$OUT/$seg.base.log"; then
    echo "FAIL make-base $FAM $seg: llama-perplexity rc=$rc, see $OUT/$seg.base.log" >&2; rm -f "$OUT/$seg.base.tmp"; exit 1
  fi
  sz=$(wc -c < "$OUT/$seg.base.tmp" 2>/dev/null || echo 0)
  if [ "$sz" -lt 1048576 ]; then
    echo "FAIL make-base $FAM $seg: base file is $sz bytes (< 1 MB)" >&2; rm -f "$OUT/$seg.base.tmp"; exit 1
  fi
  mv "$OUT/$seg.base.tmp" "$OUT/$seg.base"
done
ls -l "$OUT"
