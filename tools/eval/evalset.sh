#!/usr/bin/env bash
# One agent run for (model, set, rep), graded by the harness.
# Usage: evalset.sh <provider> <model|-> <easy|hard|short> <rep> [key]
#   key names the results dir (default: provider, or provider-model); $EVAL_ROOT/results/<set>/<key>/rep<rep>.json
# Env: EVAL_TASK_MAX_MIN (default 120 here) passed to --max-minutes.
set -u
. "$(dirname "$0")/lib.sh"; . "$E/instrument.sh"
provider=${1:?provider} model=${2:?model or -} set=${3:?set} rep=${4:?rep}
if [ -n "${5:-}" ]; then key=$5; elif [ "$model" = - ]; then key=$provider; else key=$provider-$model; fi
T=$E/config-eval.template.yaml
unset ANTHROPIC_API_KEY
d=$EVAL_ROOT/work/$set/$key/rep$rep; res=$EVAL_ROOT/results/$set/$key/rep$rep.json
mkdir -p "$EVAL_ROOT/results/$set/$key"; rm -rf "$d"; mkdir -p "$d"
cp "$T" "$d/config.yaml"; export PAI_CONFIG_FILE=$d/config.yaml
python3 -I "$E/evalset.py" prep "$set" "$d" || exit 2
if [ "$set" = short ]; then
  what="write ONLY the exact final answer (no explanation, no extra text) to out/<id>.txt"; fields="id, prompt"
else
  what="write ONLY the complete, self-contained Python solution (imports included, entry point named in the task, no tests, no input()) to out/<id>.py"; fields="id, entry, prompt"
fi
cat > "$d/spec.txt" <<SPEC
Solve every task in tasks.jsonl (one JSON object per line: $fields). For task i, $what.
Rules: no tests, no internet, no running code; you have only the Read and Write tools. Read nothing but tasks.jsonl. Write all files in out/ relative to the current directory, one file per task id, and do every task. Finish with a one-line report.
SPEC
margs=(); [ "$model" != - ] && margs=(--model "$model")
t0=$(date +%s)
run() { ( cd "$d" && env -u ITERM_SESSION_ID -u TERM_SESSION_ID -u TMUX -u TMUX_PANE -u ANTHROPIC_API_KEY \
  pai worker run --provider "$provider" ${margs[@]+"${margs[@]}"} --class implement --no-worktree --cwd . --max-minutes "${EVAL_TASK_MAX_MIN:-120}" \
  --label "eval $key $set rep$rep bench" --spec spec.txt --allowedTools 'Read,Write' --output-format json > worker.json 2> worker.err ); }
run; wrc=$?
wall=$(( $(date +%s) - t0 ))
inst=$(instrument_of "$d/worker.json" "$d/worker.err")
python3 -I "$E/evalset.py" grade "$set" "$d" "$res" "$key" "$rep" "$wall" "$wrc" "$d/worker.json" "$inst"
echo "$(date +%H:%M:%S) $key $set rep$rep $(jq -r '"status=\(.status) pass=\(.passed)/\(.n) wall=\(.wall_s)s tok/s=\(.tok_per_s)"' "$res")" >> "$EVAL_ROOT/progress.md"
