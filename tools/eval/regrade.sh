#!/usr/bin/env bash
# Regrade an existing run (run it OUTSIDE the worker sandbox so hard tests get sandbox-exec; inside it falls back to a plain run).
# Usage: regrade.sh <set> <work-dir> <result.json> [key] [rep]
set -u
. "$(dirname "$0")/lib.sh"
[ $# -ge 3 ] || { echo "usage: regrade.sh <easy|hard|short> <work-dir> <result.json> [key] [rep]" >&2; exit 2; }
exec python3 -I "$E/regrade.py" "$@"
