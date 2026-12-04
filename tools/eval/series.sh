#!/usr/bin/env bash
# series.sh [--dry-run] [--models a,b,c] [--sets hard,easy,short] [--paths raw,router] [--parallel N] [--results DIR]
# Weekend driver: for each model start it, then run every (path, set) cell through capture proxies,
# grade, score loops, append one row per cell to <results DIR>/results.tsv. Resumable (a cell with a row is skipped).
# --dry-run prints the whole plan and executes nothing (no pai call, no GPU, no files written).
# Env: EVAL_ROOT (default $HOME/.cache/pai/eval), EVAL_MODELS_DIR (default $EVAL_ROOT/models),
#      CAP_HARD/CAP_EASY/CAP_SHORT per-cell wall cap in seconds (default 14400/7200/3600),
#      EVAL_TASK_MAX_MIN per-task timeout in minutes (default 25), HEALTH_TRIES (default 4, each up to 590 s).
set -u

SELF=$(cd "$(dirname "$0")" && pwd)
DEFAULT_MODELS=qwen4,signal-2,gyro-s-v3,gyro-m,gyro-l,inkling
MODELS_CSV=$DEFAULT_MODELS SETS_CSV=hard,easy,short PATHS_CSV=raw,router PARALLEL=2 DRY=0 RESULTS_DIR=""
while [ $# -gt 0 ]; do
  case $1 in
    --dry-run) DRY=1 ;;
    --models) MODELS_CSV=$2; shift ;;
    --sets) SETS_CSV=$2; shift ;;
    --paths) PATHS_CSV=$2; shift ;;
    --parallel) PARALLEL=$2; shift ;;
    --results) RESULTS_DIR=$2; shift ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

REAL_ROOT=${EVAL_ROOT:-$HOME/.cache/pai/eval}
if [ $DRY = 1 ]; then EVAL_ROOT='$EVAL_ROOT'; E='tools/eval'; else EVAL_ROOT=$REAL_ROOT; E=$SELF; fi
export EVAL_MODELS_DIR=${EVAL_MODELS_DIR:-$EVAL_ROOT/models}
[ -n "$RESULTS_DIR" ] || RESULTS_DIR=$EVAL_ROOT
TSV=$RESULTS_DIR/results.tsv
LOG=$EVAL_ROOT/series.log
MODELS_YAML=$SELF/models.yaml
CAP_HARD=${CAP_HARD:-14400} CAP_EASY=${CAP_EASY:-7200} CAP_SHORT=${CAP_SHORT:-3600}
TASK_MIN=${EVAL_TASK_MAX_MIN:-25}
HEALTH_TRIES=${HEALTH_TRIES:-4}
RAW_PORTS=(8065 8066) ROUTER_PORTS=(8055 8056)
# runtimes that are never competing: eval providers, small always-on services
KEEP_RE='^(eval-.*|ollama|docker-model-runner|apple-fm)$'
HEADER=$'model\tpath\tset\tstatus\tpass\tn\twall_s\ttok_s\tloopcut\tlongthink\tts'

IFS=, read -r -a MODELS <<< "$MODELS_CSV"
IFS=, read -r -a SETS <<< "$SETS_CSV"
IFS=, read -r -a PATHS <<< "$PATHS_CSV"

say() { printf '%s\n' "$*"; }
log() { [ $DRY = 1 ] || printf '%s %s\n' "$(date '+%F %T')" "$*" >> "$LOG"; }
# X "shell string": print it, run it unless dry-run
X() { printf '  $ %s\n' "$1"; log "\$ $1"; [ $DRY = 1 ] || eval "$1"; }
cap_of() { case $1 in hard) echo "$CAP_HARD";; easy) echo "$CAP_EASY";; *) echo "$CAP_SHORT";; esac; }

COMP=""        # runtimes that ran before the series (live run only)
PIDS_DIR=$EVAL_ROOT/run
CUR_MODEL="" CUR_STOP_NAME="" CUR_METHOD="" CUR_PORTS=""

stop_proxies() { # stop_proxies: kill every capture proxy of this series
  [ $DRY = 1 ] && return 0
  for f in "$PIDS_DIR"/proxy-*.pid; do
    [ -f "$f" ] || continue
    kill "$(cat "$f")" 2>/dev/null; rm -f "$f"
  done
}
stop_model() { # stop_model: stop the model under test (pidfile method kills pid and the port listener)
  [ $DRY = 1 ] && return 0
  if [ "$CUR_METHOD" = pai ]; then pai models stop "$CUR_STOP_NAME" >> "$LOG" 2>&1
  else
    for f in "$PIDS_DIR"/model-*.pid; do [ -f "$f" ] && { kill "$(cat "$f")" 2>/dev/null; rm -f "$f"; }; done
    for p in ${CUR_PORTS//,/ }; do lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null | xargs kill 2>/dev/null; done
  fi
  CUR_METHOD=""
}
restore() {
  [ $DRY = 1 ] && return 0
  trap - EXIT INT TERM
  [ -n "${GPU_MARK:-}" ] && rm -f "$GPU_MARK"
  log "cleanup: stopping proxies and model, restoring: ${COMP:-nothing}"
  stop_proxies; [ -n "$CUR_METHOD" ] && stop_model
  for r in $COMP; do pai models start "$r" >> "$LOG" 2>&1; done
}

# ---- preamble -------------------------------------------------------------------------------
say "# series plan: models=$MODELS_CSV sets=$SETS_CSV paths=$PATHS_CSV parallel=$PARALLEL"
say "# results: $TSV (header once; a (model,path,set) row that exists is skipped on a live run, timeout rows included)"
say "# log: $LOG; per-cell caps (s): hard=$CAP_HARD easy=$CAP_EASY short=$CAP_SHORT; per-task cap ${TASK_MIN} min"
say "# power: no power-mode command in pai (pai power = battery guard only): record pmset state, run under caffeinate -dimsu, change nothing"
if [ $DRY = 0 ]; then
  if [ -z "${EVAL_CAFFEINATED:-}" ]; then EVAL_CAFFEINATED=1 exec caffeinate -dimsu "$0" "$@"; fi
  mkdir -p "$EVAL_ROOT"/{yaml,run,results,work,capture,strata} "$RESULTS_DIR"
  [ -f "$TSV" ] || printf '%s\n' "$HEADER" > "$TSV"
  { echo "series start $(date '+%F %T')"; pmset -g 2>&1 | head -20; pmset -g assertions 2>&1 | head -8; } >> "$LOG"
  COMP=$(pai models --json 2>/dev/null | jq -r '.runtimes[]|select(.status=="running")|.name' | grep -Ev "$KEEP_RE" | tr '\n' ' ')
  log "running before the series (restored at the end): ${COMP:-none}"
  GPU_MARK=${PAI_GPU_RESERVED_FILE:-${PAI_HOME:-$HOME/.pai}/state/gpu-reserved}
  mkdir -p "$(dirname "$GPU_MARK")" && echo $$ > "$GPU_MARK"   # the helper skips GPU fallbacks while this pid lives (src/workers/gpu-reserved.ts)
  trap restore EXIT; trap 'exit 130' INT; trap 'exit 143' TERM
else
  say "  \$ pmset -g > log; pmset -g assertions > log      # record power state"
  say "  \$ exec caffeinate -dimsu series.sh ...            # whole series stays awake"
  say "  \$ COMP=\$(pai models --json | jq -r '.runtimes[]|select(.status==\"running\")|.name' | grep -Ev '$KEEP_RE')   # recorded, restored on EXIT/INT/TERM with: pai models start <name>"
  say "  \$ test -f $TSV || echo '<header: model path set status pass n wall_s tok_s loopcut longthink ts>' > $TSV"
fi

# ---- per model ------------------------------------------------------------------------------
for m in "${MODELS[@]}"; do
  eval "$(ruby "$SELF/models-get.rb" "$MODELS_YAML" "$m")" || { echo "bad model: $m" >&2; exit 2; }
  IFS=, read -r -a MP <<< "$M_PORTS"
  PORT_A=${MP[0]} PORT_B=${MP[1]:-${MP[0]}}
  say ""
  say "== model $m ($M_KIND, instances=$M_INST, ports=$M_PORTS, mem_gb=$M_MEM each${M_NOTE:+; $M_NOTE})"
  CUR_MODEL=$m CUR_STOP_NAME=$M_STOPNAME CUR_METHOD=$M_STOP CUR_PORTS=$M_PORTS

  say "-- stop competing runtimes"
  if [ $DRY = 1 ]; then
    say "  \$ for r in <running runtimes recorded at start, minus eval-*/ollama/docker-model-runner/apple-fm${M_STOPNAME:+, minus $M_STOPNAME}>; do pai models stop \$r; done"
  else
    for r in $COMP; do [ "$r" = "$M_STOPNAME" ] && continue; X "pai models stop $r >> \"$LOG\" 2>&1"; done
  fi

  say "-- start $M_INST instance(s)"
  idx=0
  for inst in a b; do
    [ $idx -ge "$M_INST" ] && break
    port=${MP[$idx]}
    cfg=""
    if [ "$M_KIND" = strata ]; then
      cfg=$EVAL_ROOT/strata/$m-$port.json
      X "jq --arg port $port --arg log \"$EVAL_ROOT/strata/$m-$port.log\" --arg slots \"$EVAL_ROOT/strata/slots-$m-$port\" --arg native \"$M_S_NATIVE\" --arg pack \"$M_S_PACK\" --arg name \"eval-model\" '.port=(\$port|tonumber) | .log=\$log | .slot_save_path=\$slots | .model_name=\$name | .tokenizer=(\$pack+\"/tokenizer\") | .args=(.args | (index(\"--native\")) as \$n | (index(\"--pack\")) as \$p | .[\$n+1]=\$native | .[\$p+1]=\$pack)' \"$M_S_BASE\" > \"$cfg\""
    fi
    cmd=${M_START//\{port\}/$port}; cmd=${cmd//\{instance\}/$inst}; cmd=${cmd//\{ctx\}/$M_CTX}; cmd=${cmd//\{name\}/$m}; cmd=${cmd//\{config\}/$cfg}
    if [ "$M_STOP" = pai ]; then
      X "$cmd >> \"$LOG\" 2>&1"
    else
      X "nohup bash -c '$cmd' > \"$EVAL_ROOT/work/server-$m-$inst.log\" 2>&1 & echo \$! > \"$PIDS_DIR/model-$m-$inst.pid\""
    fi
    idx=$((idx+1))
  done
  say "-- wait healthy (bounded: $HEALTH_TRIES x pai worker wait-url --max 590)"
  idx=0 HEALTHY=1
  for inst in a b; do
    [ $idx -ge "$M_INST" ] && break
    url=${M_HEALTH//\{port\}/${MP[$idx]}}
    printf '  $ for t in 1..%s: pai worker wait-url %s --max 590 (exit 0 = healthy)\n' "$HEALTH_TRIES" "$url"
    if [ $DRY = 0 ]; then
      ok=0; for t in $(seq "$HEALTH_TRIES"); do pai worker wait-url "$url" --max 590 >> "$LOG" 2>&1 && { ok=1; break; }; done
      [ $ok = 1 ] || { log "model $m instance $inst not healthy"; HEALTHY=0; }
    fi
    idx=$((idx+1))
  done
  if [ $HEALTHY = 0 ]; then
    for path in "${PATHS[@]}"; do for set in "${SETS[@]}"; do
      printf '%s\t%s\t%s\tnostart\t-\t-\t0\t-\t0\t0\t%s\n' "$m" "$path" "$set" "$(date '+%F %T')" >> "$TSV"
    done; done
    stop_model; continue
  fi

  for path in "${PATHS[@]}"; do
    if [ "$path" = raw ]; then LA=${RAW_PORTS[0]} LB=${RAW_PORTS[1]} PROV=eval-raw-a,eval-raw-b
    else LA=${ROUTER_PORTS[0]} LB=${ROUTER_PORTS[1]} PROV=eval-a,eval-b; fi
    key=$m-$path
    say "-- path $path (providers $PROV, proxies $LA->$PORT_A and $LB->$PORT_B)"
    YAMLARG=""
    if [ "$path" = raw ]; then
      YAMLARG="workers-capture-$m.yaml"
      X "sed -e 's/@PORT_A@/$LA/g' -e 's/@PORT_B@/$LB/g' \"$E/workers-capture.template.yaml\" > \"$EVAL_ROOT/yaml/$YAMLARG\""
    fi
    for set in "${SETS[@]}"; do
      cap=$EVAL_ROOT/capture/$key/$set
      say "-- cell $m $path $set (cap $(cap_of "$set") s)"
      if [ $DRY = 0 ] && awk -F'\t' -v m="$m" -v p="$path" -v s="$set" '$1==m&&$2==p&&$3==s{f=1} END{exit !f}' "$TSV"; then
        say "  skip: row exists"; continue
      fi
      X "mkdir -p \"$cap/a\" \"$cap/b\""
      X "LISTEN_PORT=$LA UP_PORT=$PORT_A CAP_DIR=\"$cap/a\" nohup node \"$E/capture-proxy.mjs\" > \"$cap/proxy-a.log\" 2>&1 & echo \$! > \"$PIDS_DIR/proxy-a.pid\""
      X "LISTEN_PORT=$LB UP_PORT=$PORT_B CAP_DIR=\"$cap/b\" nohup node \"$E/capture-proxy.mjs\" > \"$cap/proxy-b.log\" 2>&1 & echo \$! > \"$PIDS_DIR/proxy-b.pid\""
      CMD="EVAL_TASK_MAX_MIN=$TASK_MIN perl \"$E/run-capped.pl\" $(cap_of "$set") bash \"$E/evalsplit.sh\" $PROV $set $key $PARALLEL${YAMLARG:+ $YAMLARG}"
      if [ $DRY = 1 ]; then
        say "  \$ t0=\$(date +%s); $CMD > \"$cap/evalsplit.out\" 2>&1; rc=\$?      # rc 124 = cell timeout -> status=timeout"
        [ "$set" = hard ] && say "  \$ bash \"$E/regrade.sh\" hard \"$EVAL_ROOT/work/hard/$key\" \"$EVAL_ROOT/results/hard/$key/rep1.json\"   # grading outside the sandbox"
        say "  \$ stop proxies; for d in a b: node \"$E/capture-proxy.mjs\" --summary \"$cap/\$d\"  -> loopcut, longthink (summed); npx tsx \"$E/loop-score.ts\" \"$cap\""
        say "  \$ printf '%s\\t...' $m $path $set <status> <pass> <n> <wall_s> <tok_s|-> <loopcut> <longthink> <ts> >> $TSV"
        continue
      fi
      t0=$(date +%s)
      eval "$CMD" > "$cap/evalsplit.out" 2>&1; rc=$?
      wall=$(( $(date +%s) - t0 ))
      tail -3 "$cap/evalsplit.out" >> "$LOG"
      status=ok; [ $rc -eq 124 ] && status=timeout; [ $rc -ne 0 ] && [ $rc -ne 124 ] && status=fail
      if [ "$set" = hard ] && [ $status = ok ]; then
        bash "$E/regrade.sh" hard "$EVAL_ROOT/work/hard/$key" "$EVAL_ROOT/results/hard/$key/rep1.json" > "$cap/regrade.out" 2>&1 || status=regrade-fail
        tail -3 "$cap/regrade.out" >> "$LOG"
      fi
      stop_proxies; sleep 1
      lc=0 lt=0
      for d in a b; do
        s=$(node "$E/capture-proxy.mjs" --summary "$cap/$d" 2>/dev/null)
        lc=$(( lc + $(sed -n 's/.*loopcut=\([0-9]*\).*/\1/p' <<< "$s" | head -1 | grep . || echo 0) ))
        lt=$(( lt + $(sed -n 's/.*longthink=\([0-9]*\).*/\1/p' <<< "$s" | head -1 | grep . || echo 0) ))
      done
      npx tsx "$E/loop-score.ts" "$cap" > "$cap/loop-score.out" 2>&1 || true
      txt=$(cat "$cap/regrade.out" "$cap/evalsplit.out" 2>/dev/null)
      pn=$(grep -o 'pass=[0-9]*/[0-9]*' <<< "$txt" | tail -1)
      pass=${pn#pass=}; pass=${pass%/*}; n=${pn#*/}
      toks=$(grep -o 'tok_s=[0-9.]*' <<< "$txt" | tail -1); toks=${toks#tok_s=}
      printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$m" "$path" "$set" "$status" "${pass:--}" "${n:--}" "$wall" "${toks:--}" "$lc" "$lt" "$(date '+%F %T')" >> "$TSV"
      log "cell $m $path $set status=$status pass=${pass:--}/${n:--} wall=${wall}s loopcut=$lc longthink=$lt"
    done
  done

  say "-- stop model $m (proxies already stopped per cell)"
  if [ $DRY = 1 ]; then
    if [ "$M_STOP" = pai ]; then say "  \$ pai models stop $M_STOPNAME"
    else say "  \$ kill pids in $PIDS_DIR/model-$m-*.pid; kill listeners on ports $M_PORTS"; fi
  else stop_model; fi
done

say ""
if [ $DRY = 1 ]; then
  say "== end: restore recorded runtimes: for r in \$COMP; do pai models start \$r; done (also on EXIT/INT/TERM)"
else
  restore; log "series done"
fi
