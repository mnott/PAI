#!/bin/zsh
# KLD fairness run (operator 2026-12-06 07:09 "keep going, don't wait"): suites now, then after the BF16 download a freeze window.
K=$HOME/.cache/pai/strata-bench/r3/kld; T=$K/tools; LB=$HOME/llama.cpp-qwen4/build/bin; export LLAMA_BIN=$LB
cd $K
while pgrep -f fetch-ref.sh >/dev/null; do sleep 60; done
echo "$(date +%T) download finished: $(du -sh $K/ref | cut -f1)"
pai freeze --for 4h 2>&1 | tail -1
for q in $(lsof -nP -iTCP:8049 -sTCP:LISTEN -t); do kill $q; done; sleep 10
( cd $HOME/llama.cpp-qwen4 && cmake --build build --target llama-tokenize llama-perplexity -j 8 2>&1 | tail -3 ) || echo "BUILD FAILED"
python3 -I $T/make-suite.py --family qwen4 --vocab-gguf $HOME/Strata-data/models/Qwen4-35B-A3B/UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf --tokenize-bin $LB/llama-tokenize || echo "SUITE qwen4 FAILED"
python3 -I $T/make-suite.py --family inkling --vocab-gguf $HOME/models/inkling-2-mini/Inkling-2-Mini-UD-Q4_K_XL.gguf --out $K/suite-inkling --tokenize-bin $LB/llama-tokenize || echo "SUITE inkling FAILED"
echo "$(date +%T) tools built, suites done"
R=$K/ref/unsloth/Qwen4-35B-A3B-GGUF/BF16/Qwen4-35B-A3B-BF16-00001-of-00003.gguf
NGL=0 $T/make-base.sh qwen4 $R && echo "$(date +%T) base qwen4 ok" || echo "BASE qwen4 FAILED"
SUITE=$K/suite-inkling $T/make-base.sh inkling $K/ref/ggml-org/Inkling-2-Mini-GGUF/Inkling-2-Mini-BF16.gguf && echo "$(date +%T) base inkling ok" || echo "BASE inkling FAILED"
$T/score-gguf.sh qwen4 UD-Q6_K_XL $HOME/Strata-data/models/Qwen4-35B-A3B/UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf || echo "SCORE qwen4 Q6 FAILED"
SUITE=$K/suite-inkling $T/score-gguf.sh inkling UD-Q4_K_XL $HOME/models/inkling-2-mini/Inkling-2-Mini-UD-Q4_K_XL.gguf || echo "SCORE inkling Q4 FAILED"
/opt/homebrew/Cellar/omlx/0.8.5/libexec/bin/python3.11 $T/score-mlx.py mlx-dump --model $HOME/models/omlx/Qwen4-35B-A3B-oQ4e-mtp --ids $K/suite/ids-qwen4.json --out $K/student/qwen4-oQ4e \
 && python3 -I $T/score-mlx.py score --base-dir $K/base/qwen4 --ids $K/suite/ids-qwen4.json --student $K/student/qwen4-oQ4e --label oQ4e-mtp --out $K/out/qwen4/oQ4e.json || echo "MLX oQ4e FAILED"
pai thaw 2>&1 | tail -1
pai models start inkling-splash 2>&1 | tail -1
ls -R $K/out 2>/dev/null | head; echo "$(date +%T) kld run done"
