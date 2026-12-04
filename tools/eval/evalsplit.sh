#!/usr/bin/env bash
# One agent run PER TASK (the L2 reality), P runs in parallel, then graded together as one run of the whole set.
# usage: evalsplit.sh <provider[,provider2,…] round-robin by task id> <set> <key> <parallel> [<yaml>]
#   -> $EVAL_ROOT/results/<set>/<key>/rep1.json, per-task walls in $EVAL_ROOT/work/<set>/<key>/walls.tsv
#   <yaml>: workers yaml, relative names resolved in $EVAL_ROOT/yaml, else absolute (default workers-capture.yaml)
# Env: EVAL_TASK_MAX_MIN (default 30) per-task --max-minutes.
set -u
. "$(dirname "$0")/lib.sh"; . "$E/instrument.sh"
provider=${1:?provider} set=${2:?set} key=${3:?key} P=${4:-2}
export PAI_BENCH_GO=1 PAI_WORKERS_YAML=$(resolve_yaml "${5:-workers-capture.yaml}")
export EVAL_TASK_MAX_MIN=${EVAL_TASK_MAX_MIN:-30}
root=$EVAL_ROOT/work/$set/$key; rm -rf "$root"; mkdir -p "$root/all/out" "$EVAL_ROOT/results/$set/$key"
ids=$(python3 -I -c "import json,sys;sys.path.insert(0,'$E');import evalset;print(' '.join(str(t['id']) for t in evalset.load('$set')))")
one() {
  id=$1; d=$root/t$id; mkdir -p "$d"
  IFS=, read -ra provs <<< "$provider"; prov=${provs[$(( id % ${#provs[@]} ))]}
  cp "$E/config-eval.template.yaml" "$d/config.yaml"
  EVAL_ONLY=$id python3 -I "$E/evalset.py" prep "$set" "$d" || return 2
  if [ "$set" = short ]; then what="write ONLY the exact final answer (no explanation, no extra text) to out/<id>.txt"; fields="id, prompt";
  else what="write ONLY the complete, self-contained Python solution (imports included, entry point named in the task, no tests, no input()) to out/<id>.py"; fields="id, entry, prompt"; fi
  printf 'Solve the task in tasks.jsonl (one JSON object: %s): %s.\nRules: no tests, no internet, no running code; you have only the Read and Write tools. Read nothing but tasks.jsonl. Write the file in out/ relative to the current directory. Finish with a one-line report.\n' "$fields" "$what" > "$d/spec.txt"
  t0=$(date +%s)
  ( cd "$d" && env -u ITERM_SESSION_ID -u TERM_SESSION_ID -u TMUX -u TMUX_PANE -u ANTHROPIC_API_KEY PAI_CONFIG_FILE=$d/config.yaml \
    pai worker run --provider "$prov" --class implement --no-worktree --cwd . --max-minutes "$EVAL_TASK_MAX_MIN" \
    --label "eval $key $set t$id bench" --spec spec.txt --allowedTools 'Read,Write' --output-format json > worker.json 2> worker.err )
  echo -e "$id\t$(( $(date +%s) - t0 ))\t$(grep -m1 -Eo 'route [^ ]+' $d/worker.err)" >> "$root/walls.tsv"
  cp "$d"/out/* "$root/all/out/" 2>/dev/null
}
export -f one; export E root set key provider EVAL_ROOT
t0=$(date +%s)
echo $ids | tr ' ' '\n' | xargs -P "$P" -I{} bash -c 'one {}'
wall=$(( $(date +%s) - t0 ))
EVAL_ONLY= python3 -I "$E/evalset.py" prep "$set" "$root/all" >/dev/null; cp "$root"/t*/out/* "$root/all/out/" 2>/dev/null
python3 -I "$E/evalset.py" grade "$set" "$root/all" "$EVAL_ROOT/results/$set/$key/rep1.json" "$key" 1 "$wall" 0 /dev/null unknown
echo "$(date +%T) $key $set split P=$P wall=${wall}s $(jq -r '"pass=\(.passed)/\(.n)"' "$EVAL_ROOT/results/$set/$key/rep1.json") per-task walls: $(sort -k2 -n "$root/walls.tsv" | awk '{s+=$2} END {printf "mean %.0fs", s/NR}')" | tee -a "$EVAL_ROOT/reps-split.log"
