# Shared paths for the eval harness; source it: . "$(dirname "$0")/lib.sh"
# results: $EVAL_ROOT/results/<set>/<key>/   work: $EVAL_ROOT/work/<set>/<key>/   capture: $EVAL_ROOT/capture/<key>/
E=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
EVAL_ROOT=${EVAL_ROOT:-$HOME/.cache/pai/eval}
export E EVAL_ROOT
SCRATCH=${TMPDIR:-/tmp}
mkdir -p "$EVAL_ROOT/results" "$EVAL_ROOT/work" "$EVAL_ROOT/capture" "$EVAL_ROOT/yaml" 2>/dev/null
# resolve_yaml <name|path>: relative names live in $EVAL_ROOT/yaml, absolute paths pass through
resolve_yaml() { case $1 in /*) printf %s "$1" ;; *) printf %s "$EVAL_ROOT/yaml/$1" ;; esac; }
