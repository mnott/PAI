#!/usr/bin/env bash
# llama.cpp built-in KLD of one quant against the base files; stdout log kept per segment.
#   score-gguf.sh FAMILY LABEL QUANT_GGUF_FIRST_SHARD
#   e.g. score-gguf.sh qwen4 UD-Q6_K_XL ~/Strata-data/models/Qwen4-35B-A3B/UD-Q6_K_XL/<first shard>.gguf
#        score-gguf.sh qwen4 UD-Q4_K_XL <path>      score-gguf.sh inkling UD-Q4_K_XL ~/models/inkling-2-mini/Inkling-2-Mini-UD-Q4_K_XL.gguf
# -c 1024 (must equal make-base.sh): 2 chunks per segment, 1022 scored tokens. Exits non-zero on any llama-perplexity failure.
# Env: LLAMA_BIN, NGL, SUITE as in make-base.sh. llama-perplexity must be the same build family as for the base.
set -euo pipefail
FAM="$1"; LABEL="$2"; Q="$3"
ROOT="$HOME/.cache/pai/strata-bench/r3/kld"
BASE="$ROOT/base/$FAM"; SUITE="${SUITE:-$ROOT/suite}"; OUT="$ROOT/out/$FAM/$LABEL"
LB="${LLAMA_BIN:-$HOME/llama.cpp-qwen4/build/bin}"; [ -x "$LB/llama-perplexity" ] || LB="$(dirname "$(command -v llama-perplexity)")"
mkdir -p "$OUT"
for seg in prose code agent; do
  [ -f "$BASE/$seg.base" ] && [ "$(wc -c < "$BASE/$seg.base")" -ge 1048576 ] || { echo "FAIL score-gguf: base $BASE/$seg.base missing or < 1 MB" >&2; exit 1; }
  rc=0
  "$LB/llama-perplexity" -m "$Q" -f "$SUITE/$seg.txt" -c 1024 -b 1024 -ub 512 -ngl "${NGL:-99}" \
    --kl-divergence-base "$BASE/$seg.base" --kl-divergence > "$OUT/$seg.log" 2>&1 || rc=$?
  if [ "$rc" -ne 0 ] || grep -q "E perplexity:" "$OUT/$seg.log"; then
    tail -5 "$OUT/$seg.log" >&2; echo "FAIL score-gguf $FAM $LABEL $seg: llama-perplexity rc=$rc" >&2; exit 1
  fi
  grep -qE "Mean +KLD" "$OUT/$seg.log" || { echo "FAIL score-gguf $FAM $LABEL $seg: no KLD result in $OUT/$seg.log" >&2; exit 1; }
  echo "== $FAM $LABEL $seg"; grep -E "Mean +KLD|99.0%|95.0%|Median +KLD|Same top p|Mean +PPL|Mean +ln\(PPL" "$OUT/$seg.log" | head -12
done
