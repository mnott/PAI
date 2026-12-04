#!/usr/bin/env python3
"""Mean +- sd table per comparison cell over the eval results.

Usage: python3 -I tools/eval/stats.py [--md FILE] [--root DIR] [--cells FILE]
Reads <root>/results/<set>/<key>/rep1.json, maps keys to cells via cells.yaml.
Sample standard deviation (n-1). Cells with n<3 are flagged.
"""
import argparse, json, os, re, statistics, sys
from collections import defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
SETS = ["short", "easy", "hard", "real"]
DEFAULT_ROOT = os.path.expanduser("~/.cache/pai/strata-bench/r3/eval")


def scalar(v):
    v = v.strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in "'\"":
        return v[1:-1]
    v = re.sub(r"\s+#.*$", "", v)
    if v == "true":
        return True
    if v == "false":
        return False
    if re.fullmatch(r"-?\d+", v):
        return int(v)
    return v


def load_cells(path):
    """Parse the small YAML subset: top-level lists of flat mappings."""
    data, sect, cur = {}, None, None
    with open(path) as f:
        for raw in f:
            line = raw.rstrip("\n")
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            if not line.startswith(" "):
                sect = line.split(":")[0].strip()
                data[sect] = []
                cur = None
                continue
            s = line.strip()
            if s.startswith("- "):
                cur = {}
                data[sect].append(cur)
                s = s[2:]
            k, _, v = s.partition(":")
            cur[k.strip()] = scalar(v)
    return data


def lookup(items, key):
    for it in items:
        if "key" in it and it["key"] == key:
            return it, None
        if "match" in it:
            m = re.fullmatch(it["match"], key)
            if m:
                return it, m
    return None, None


def expand(v, m):
    return m.expand(v) if (m and isinstance(v, str)) else v


def ms(xs, scale=1.0, fmt="%.1f"):
    xs = [x * scale for x in xs]
    if not xs:
        return "-"
    sd = statistics.stdev(xs) if len(xs) > 1 else 0.0
    return (fmt + " ± " + fmt) % (statistics.mean(xs), sd)


def rng(xs, scale=1.0, fmt="%.1f"):
    xs = [x * scale for x in xs]
    return "-" if not xs else (fmt + " / " + fmt) % (min(xs), max(xs))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--md")
    ap.add_argument("--root", default=DEFAULT_ROOT)
    ap.add_argument("--cells", default=os.path.join(HERE, "cells.yaml"))
    a = ap.parse_args()
    cfg = load_cells(a.cells)
    cells, excl, qo = cfg.get("cells", []), cfg.get("exclude", []), cfg.get("quiet_override", [])
    out, unmapped = [], defaultdict(list)
    for st in SETS:
        d = os.path.join(a.root, "results", st)
        if not os.path.isdir(d):
            continue
        groups = defaultdict(list)  # label -> [(key, passed, n, wall|None)]
        for key in sorted(os.listdir(d)):
            fp = os.path.join(d, key, "rep1.json")
            if not os.path.isfile(fp):
                continue
            if lookup(excl, key)[0]:
                continue
            c, m = lookup(cells, key)
            if not c:
                unmapped[st].append(key)
                continue
            try:
                r = json.load(open(fp))
            except Exception:
                continue
            if r.get("passed") is None or not r.get("n"):
                continue
            quiet = c.get("quiet", True) and not lookup(qo, key)[0]
            wall = r.get("wall_s") if quiet else None
            lab = "%s / %s / reason=%s / P%s" % tuple(
                expand(c.get(f, "?"), m) for f in ("candidate", "runtime", "reasoning", "lanes"))
            groups[lab].append((key, r["passed"], r["n"], wall))
        if not groups:
            continue
        out.append("### %s\n" % st)
        out.append("| cell | n | score mean ± sd | score min/max | wall mean ± sd (min) | wall min/max (min) | note |")
        out.append("|---|---|---|---|---|---|---|")
        for lab in sorted(groups):
            rs = groups[lab]
            sc = [x[1] for x in rs]
            ws = [x[3] for x in rs if x[3] is not None]
            tot = sorted({x[2] for x in rs})
            note = []
            if len(rs) < 3:
                note.append("n<3")
            if len(ws) != len(rs):
                note.append("wall n=%d" % len(ws))
            nn = "/".join(map(str, tot))
            out.append("| %s | %d | %s (of %s) | %s | %s | %s | %s |" % (
                lab, len(rs), ms(sc), nn, rng(sc, fmt="%d"),
                ms(ws, 1 / 60.0), rng(ws, 1 / 60.0), ", ".join(note)))
        out.append("")
    if unmapped:
        out.append("Unmapped keys (not in cells.yaml): " + "; ".join(
            "%s: %d" % (s, len(v)) for s, v in unmapped.items()))
        out.append("")
    text = "\n".join(out)
    if a.md:
        open(a.md, "w").write(text)
    else:
        print(text)


if __name__ == "__main__":
    main()
