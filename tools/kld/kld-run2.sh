#!/bin/zsh
# KLD round 2: only the cells to redo. Run by L0 in a freeze window (GPU/CPU; this script builds llama.cpp, nothing else does).
#  1 Qwen4 Q6 rescored on CPU (NGL=0) to match the CPU BF16 base (GPU-vs-CPU backend noise inflated prose KLD)
#  2 Inkling Q4: a mainline llama.cpp tree (~/llama.cpp-kld, only llama-perplexity + llama-tokenize) loads the Unsloth
#    layout that ~/llama.cpp-qwen4 rejects; base AND score must use that same build, so the Inkling base is redone
#  3 Qwen4 oQ4e via oMLX's qwen4_exp model code (score-mlx.py), no BOS substituted for Qwen4 (ids carry no "bos")
K=$HOME/.cache/pai/strata-bench/r3/kld; T=$K/tools; D=${0:A:h}; KB=$HOME/llama.cpp-kld/build/bin; QB=$HOME/llama.cpp-qwen4/build/bin
cp $D/score-mlx.py $D/base-stats.py $T/ && chmod +x $T/*.py
cd $K
pai freeze --for 3h 2>&1 | tail -1
for q in $(lsof -nP -iTCP:8049 -sTCP:LISTEN -t); do kill $q; done; sleep 10

# mainline tree, separate from ~/llama.cpp-qwen4
if [ ! -d $HOME/llama.cpp-kld/.git ]; then git clone --depth 1 https://github.com/ggml-org/llama.cpp $HOME/llama.cpp-kld || echo "CLONE FAILED"; fi
( cd $HOME/llama.cpp-kld && git rev-parse --short HEAD && cmake -B build -DCMAKE_BUILD_TYPE=Release -DLLAMA_CURL=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_BUILD_SERVER=OFF >/dev/null \
  && cmake --build build --target llama-perplexity llama-tokenize -j 8 2>&1 | tail -3 ) || echo "BUILD FAILED"

# 1 Qwen4 Q6 on CPU, same build as the base
LLAMA_BIN=$QB NGL=0 $T/score-gguf.sh qwen4 UD-Q6_K_XL-cpu $HOME/Strata-data/models/Qwen4-35B-A3B/UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf || echo "SCORE qwen4 Q6 cpu FAILED"

# 2 Inkling: tokenize with the new build, redo base with it, score Q4 with it
export LLAMA_BIN=$KB
python3 -I $T/make-suite.py --family inkling --vocab-gguf $HOME/models/inkling-2-mini/Inkling-2-Mini-UD-Q4_K_XL.gguf --out $K/suite-inkling --tokenize-bin $KB/llama-tokenize || echo "SUITE inkling FAILED"
rm -f $K/base/inkling/*.base
SUITE=$K/suite-inkling $T/make-base.sh inkling $K/ref/ggml-org/Inkling-2-Mini-GGUF/Inkling-2-Mini-BF16.gguf && echo "$(date +%T) base inkling ok" || echo "BASE inkling FAILED"
SUITE=$K/suite-inkling $T/score-gguf.sh inkling UD-Q4_K_XL $HOME/models/inkling-2-mini/Inkling-2-Mini-UD-Q4_K_XL.gguf || echo "SCORE inkling Q4 FAILED"

# 3 MLX oQ4e (oMLX python, GPU) + scoring
/opt/homebrew/Cellar/omlx/0.8.5/libexec/bin/python3.11 $T/score-mlx.py mlx-dump --model $HOME/models/omlx/Qwen4-35B-A3B-oQ4e-mtp --ids $K/suite/ids-qwen4.json --out $K/student/qwen4-oQ4e \
 && python3 -I $T/score-mlx.py score --base-dir $K/base/qwen4 --ids $K/suite/ids-qwen4.json --student $K/student/qwen4-oQ4e --label oQ4e-mtp --out $K/out/qwen4/oQ4e.json || echo "MLX oQ4e FAILED"

python3 -I $T/base-stats.py --base-dir $K/base/qwen4 --json $K/out/qwen4/base-stats.json
pai thaw 2>&1 | tail -1
pai models start inkling-splash 2>&1 | tail -1
ls -R $K/out 2>/dev/null | head -30; echo "$(date +%T) kld run2 done"
