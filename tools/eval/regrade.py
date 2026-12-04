#!/usr/bin/env python3
"""regrade.py <set> <work-dir> <result.json> [key] [rep]: regrade an existing run (work-dir holds out/).
Keeps wall/rc/usage from an existing <result.json> and rewrites it. Works inside and outside a worker sandbox."""
import json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import evalset

s, d, res = sys.argv[1:4]
old = json.load(open(res)) if os.path.exists(res) else {}
key = sys.argv[4] if len(sys.argv) > 4 else old.get("model", os.path.basename(os.path.dirname(os.path.abspath(res))))
rep = sys.argv[5] if len(sys.argv) > 5 else old.get("rep", 1)
print("grading:", evalset._shim(), file=sys.stderr)
evalset.grade(s, d, res, key, rep, old.get("wall_s", 0), old.get("worker_rc", 0), os.path.join(d, "worker.json"), old.get("instrument_fault") or "")
