#!/bin/zsh
# KLD oQ4e redo: fixed ids from the base, re-dump all 3 segments on GPU, score all 3.
K=$HOME/.cache/pai/strata-bench/r3/kld; T=$K/tools; PY=/opt/homebrew/Cellar/omlx/0.8.5/libexec/bin/python3.11
python3 -I $T/score-mlx.py ids-from-base --base-dir $K/base/qwen4 --ids $K/suite/ids-qwen4.json --out $K/suite/ids-qwen4-fixed.json || { echo "IDS FAILED"; exit 1; }
pai freeze --for 1h 2>&1 | tail -1
for q in $(lsof -nP -iTCP:8049 -sTCP:LISTEN -t); do kill $q; done; sleep 10
rm -rf $K/student/qwen4-oQ4e
$PY $T/score-mlx.py mlx-dump --model $HOME/models/omlx/Qwen4-35B-A3B-oQ4e-mtp --ids $K/suite/ids-qwen4-fixed.json --base-dir $K/base/qwen4 --out $K/student/qwen4-oQ4e || echo "MLX DUMP FAILED"
pai thaw 2>&1 | tail -1
pai models start inkling-splash 2>&1 | tail -1
python3 -I $T/score-mlx.py score --base-dir $K/base/qwen4 --ids $K/suite/ids-qwen4-fixed.json --student $K/student/qwen4-oQ4e --label oQ4e-mtp --out $K/out/qwen4/oQ4e.json || echo "MLX SCORE FAILED"
echo "$(date +%T) kld mlx3 done"
