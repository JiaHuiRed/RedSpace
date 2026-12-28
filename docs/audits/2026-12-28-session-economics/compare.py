"""Compare the two frequent models on overlapping edit workloads in tasks.csv."""
import csv
from collections import Counter, defaultdict
from pathlib import Path
from statistics import median


def compare(tasks, high_only):
    cells = defaultdict(lambda: {"D": [], "H": []})
    for r in tasks:
        if r["model"] not in ("D", "H") or r["status"] != "reply" or r["category"] != "edit":
            continue
        if r["overnight"] == "1" or r["mixed"] == "1" or high_only and r["variant"] != "high":
            continue
        ctx = int(r["ctx0"])
        key = (r["project"], int(r["files"]) > 0, int(ctx >= 100_000) + int(ctx >= 250_000))
        cells[key][r["model"]].append(r)
    common = {k:g for k,g in cells.items() if min(map(len,g.values())) >= 3}
    print("high" if high_only else "all", "cells", len(common), "projects", len({k[0] for k in common}))
    for model in ("D", "H"):
        rows = [r for g in common.values() for r in g[model]]
        print(model, "tasks", len(rows), "sessions", len({r["sid"] for r in rows}))
    # One vote per cell: a large project cannot dominate just by having more turns.
    for name in ("chunk", "text", "wall", "steps", "tools", "new", "total", "edits", "toolsec"):
        ratios = []
        for g in common.values():
            d,h = (median(float(r[name]) for r in g[k]) for k in ("D","H"))
            if h > 0:
                ratios.append(d / h)
        if ratios:
            sign = Counter("D>H" if x>1 else "D<H" if x<1 else "=" for x in ratios)
            print(name, round(median(ratios), 3), dict(sign))


if __name__ == "__main__":
    with Path(__file__).with_name("tasks.csv").open(encoding="utf-8", newline="") as stream:
        rows = list(csv.DictReader(stream))
    compare(rows, False)
    compare(rows, True)
