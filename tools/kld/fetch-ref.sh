#!/usr/bin/env bash
# Download the BF16 reference GGUFs (resumable, idempotent) into a NEW dir; prints sizes. No GPU.
#   fetch-ref.sh [DEST]      DEST default ~/.cache/pai/strata-bench/r3/kld/ref (created; must be empty or ours)
# Env: HF_TOKEN optional. ONLY=qwen4|inkling to fetch one family. Needs: curl, jq.
set -euo pipefail
DEST="${1:-$HOME/.cache/pai/strata-bench/r3/kld/ref}"
ONLY="${ONLY:-all}"
mkdir -p "$DEST"
if [ -n "$(ls -A "$DEST" 2>/dev/null)" ] && [ ! -f "$DEST/.kld-ref" ]; then
  echo "refusing: $DEST is not empty and not a kld-ref dir" >&2; exit 2
fi
touch "$DEST/.kld-ref"
AUTH=(); [ -n "${HF_TOKEN:-}" ] && AUTH=(-H "Authorization: Bearer $HF_TOKEN")

# repo|path-in-repo  (BF16 sizes from the HF tree API 2026-12-06: Qwen4 3 shards 36+35+40 GB = ~111 GB;
# Inkling 52 GB, upcast from the vendor NVFP4/MXFP8 checkpoint, so "BF16" there is the dequantized release)
FILES=()
if [ "$ONLY" = all ] || [ "$ONLY" = qwen4 ]; then
  for i in 1 2 3; do FILES+=("unsloth/Qwen4-35B-A3B-GGUF|BF16/Qwen4-35B-A3B-BF16-0000$i-of-00003.gguf"); done
fi
if [ "$ONLY" = all ] || [ "$ONLY" = inkling ]; then
  FILES+=("ggml-org/Inkling-2-Mini-GGUF|Inkling-2-Mini-BF16.gguf")
fi

total=0
for e in "${FILES[@]}"; do
  repo="${e%%|*}"; path="${e#*|}"; url="https://huggingface.co/$repo/resolve/main/$path"
  dst="$DEST/$repo/$path"; mkdir -p "$(dirname "$dst")"
  want=$(curl -sIL "${AUTH[@]}" "$url" | tr -d '\r' | awk 'tolower($1)=="content-length:"{n=$2} END{print n}')
  have=$(stat -f%z "$dst" 2>/dev/null || echo 0)
  if [ "$want" != "" ] && [ "$have" = "$want" ]; then
    echo "have  $(numfmt --to=iec "$have" 2>/dev/null || echo "$have") $path"
  else
    echo "fetch ${want:-?} bytes $path (have $have)"
    curl -fL -C - "${AUTH[@]}" -o "$dst" "$url"
  fi
  total=$((total + $(stat -f%z "$dst")))
done
echo "total $((total / 1000000000)) GB in $DEST"
df -h "$DEST" | tail -1
