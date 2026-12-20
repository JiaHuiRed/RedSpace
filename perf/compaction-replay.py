"""Offline sensitivity analysis. No model, accounts or network calls except tokenizer data on first use."""
import argparse
import itertools
import json
import math
from collections import Counter
from functools import lru_cache
from pathlib import Path

import tiktoken

enc = tiktoken.get_encoding("o200k_base")
system = {"role": "system", "content": Path("packages/redspace/AGENTS.md").read_text(encoding="utf8")}
projects = ("requests", "gin", "express", "ripgrep", "gson")
# Standard GPT-6.3 Astra credit rate card, 2026-12-20. Never convert to included plan limits.
# https://learn.chatgpt.com/docs/pricing
INPUT, CACHED, OUTPUT = 200, 10, 1000


@lru_cache(maxsize=128)
def tokens(text):
    return enc.encode_ordinary(text)


def encode(obj):
    return tokens(json.dumps(obj, separators=(",", ":"), ensure_ascii=False))


def common(left, right):
    prefix = sum(1 for _ in itertools.takewhile(lambda x: x[0] == x[1], zip(left, right)))
    return prefix // 128 * 128 if prefix >= 1024 else 0


def tools(probes, name, params, result):
    calls, results = [], []
    for n, p in enumerate(probes):
        shared = {"toolCallId": name + str(n), "toolName": name}
        calls.append({"type": "tool-call", **shared, "input": p[params]})
        results.append({"type": "tool-result", **shared, "output": {"type": "text", "value": p[result]}})
    return {"role": "assistant", "content": calls}, {"role": "tool", "content": results}


def run(data, task, cache, compact=True, long=False, pad=0, recovery=(), refill=False):
    full = task == "covered"
    after = data["complete" if full else "after"]
    summary = data["covered" if full else "summary"]
    if pad:
        # Symmetric sensitivity only. Add the same visible summary tokens to cost and projection.
        after = json.loads(json.dumps(after))
        extra = " detail" * pad
        blocks = [item for message in after for item in message["content"]
                  if item["type"] == "text" and summary in item["text"]]
        assert len(blocks) == 1
        blocks[0]["text"] = blocks[0]["text"].replace(summary, summary + extra)
        summary += extra
    # Identical read payload across arms. No lookups charged for locations visible in the retained tail.
    probes = [] if task == "unused" else data["probes"][:1 if task == "one" else 4]
    prompt = {"role": "user", "content": "Verify up to 24 lines before editing " +
              ", ".join(p["name"] for p in probes) if probes else "Report existing findings."}
    original = [system, *data["original"]]
    history = [system, *after, prompt] if compact else [*original, prompt]
    locate = [] if not compact or full else [p for p in probes if p["via"] == "lookup"]
    prior = encode(original)
    stats = Counter(lookups=len(locate), reads=len(probes), rows=sum(p["rows"] for p in probes))

    def request(stage, messages, output):
        nonlocal prior
        current = encode(messages)
        hit = common(current, prior) if cache != "cold" else 0
        if stage == "summary" and cache.startswith("summary-miss"):
            hit = 0
        step = stats["calls"] - int(compact)
        # A supplied profile overrides the prefix model only for the specified post-summary calls.
        if compact and cache.endswith("profile") and 0 <= step < len(recovery):
            measured = round(len(current) * recovery[step] / 100)
            # A real first hit may cover a larger fixed system prefix than this fixture.
            # Later steps cannot cache new tool evidence that did not exist yet.
            hit = measured if step == 0 else min(hit, measured)
        if compact and step >= 0:
            stats.update({f"step{step+1}_hit": hit, f"step{step+1}_miss": len(current) - hit})
        miss = len(current) - hit
        amount = miss * INPUT + hit * CACHED + output * OUTPUT
        stats.update({"input": len(current), "hit": hit, "miss": miss, "output": output, "calls": 1,
                      "cost": amount, stage: amount, stage + "_miss": miss, stage + "_hit": hit})
        prior = current

    if compact:
        request("summary", [system, *data["head"], {"role": "user", "content": [
            {"type": "text", "text": data["handoff"]}]}], len(tokens(summary)))
    stage = "resume"
    for items, name, args, result in ((locate, "code_symbol", "args", "found"), (probes, "read", "params", "exact")):
        if not items:
            continue
        call, response = tools(items, name, args, result)
        request(stage, history, len(encode(call)))
        history.extend([call, response])
        stage = "lookup" if name == "code_symbol" else "reread"
        stats[name + "_tool"] = len(encode(response))
    if refill and compact and data["refill"]:
        call, response = tools(data["refill"], "read", "params", "exact")
        # Separate IDs for a second batch in the same history.
        for message in (call, response):
            for item in message["content"]:
                item["toolCallId"] += "_extra"
        request(stage, history, len(encode(call)))
        history.extend([call, response])
        stage = "refill"
        stats.update(reads=len(data["refill"]), rows=sum(p["rows"] for p in data["refill"]))
    request(stage, history, len(tokens("Review complete. No changes made.")))
    if long:
        for i in range(2):
            history += [{"role": "assistant", "content": "Review complete. No changes made."},
                        {"role": "user", "content": "Report the next step."}]
            request("followup", history, len(tokens("Review complete. No changes made.")))
    stats["last_input"] = len(prior)
    return stats


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("before", type=Path)
    cli.add_argument("after", type=Path)
    cli.add_argument("--recovery", help="Comma-separated hit percentages for long post-summary calls")
    args = cli.parse_args()
    profiles = []
    recovery = []
    if args.recovery is not None:
        try:
            recovery = [float(value) for value in args.recovery.split(",")]
        except ValueError:
            cli.error("invalid recovery percentage")
        if not 1 <= len(recovery) <= 5 or not all(0 <= value <= 100 for value in recovery):
            cli.error("expected one to five recovery percentages in [0, 100]")
        profiles.extend(("profile", "summary-miss-profile"))
    pairs = []
    for directory, label in ((args.before, "old"), (args.after, "new")):
        sample = json.loads((directory / "continuity.json").read_text(encoding="utf8"))
        print(json.dumps({"project": "continuity", "arm": label, "tokens": len(tokens(sample.pop("text"))), **sample}))
    for project in ("redspace-340000", "redspace-400000", "redspace-400000-opening",
                    "redspace-400000-80000", "redspace-400000-60000", *projects):
        a, b = [json.loads((directory / (project + ".json")).read_text(encoding="utf8"))
                for directory in (args.before, args.after)]
        assert a["project"] == b["project"] == project
        assert a.keys() == b.keys()
        assert {k for k in a if a[k] != b[k]} <= {"after", "probes", "handoff", "unshifted"}, "Different inputs or control arm"
        def evidence(sample):
            return [{k: v for k, v in p.items() if k != "via"} for p in sample["probes"]]
        assert evidence(a) == evidence(b), "Read or lookup evidence differs"
        if project.startswith("redspace-"):
            if project.endswith("-opening"):
                assert a["original"][0] != a["after"][0] and b["original"][0] == b["after"][0]
                for cache in ("warm", "summary-miss", "cold"):
                    old = run(a, "four", cache, long=True, pad=2000)
                    new = run(b, "four", cache, long=True, pad=2000)
                    unshifted = run({**b, "after": b["unshifted"]}, "four", cache, long=True, pad=2000)
                    print(json.dumps({"project": project, "task": "four", "cache": cache, "pad": 2000,
                                      "unshifted": unshifted,
                                      "placement_saving_pct": round(100 * (1 - new["cost"] / unshifted["cost"]), 3),
                                      "unit": "micro_credit", "old": old, "new": new,
                                      "saving_pct": round(100 * (1 - new["cost"] / old["cost"]), 3)}))
                continue
            smaller = project.count("-") == 2
            tasks = ("four", "refill") if smaller else ("four", "one", "unused")
            for task in tasks:
                for cache in ("warm", "summary-miss", *profiles):
                    for pad in ((2000,) if smaller else (0, 2000)):
                        old = run(a, task, cache, long=True, pad=pad, recovery=recovery, refill=task == "refill")
                        new = run(b, task, cache, long=True, pad=pad, recovery=recovery, refill=task == "refill")
                        keep = run(b, task, cache, compact=False, long=True)
                        delta = new["cost"] - keep["cost"]
                        marginal = (keep["last_input"] - new["last_input"]) * CACHED
                        print(json.dumps({"project": project, "task": task, "cache": cache, "pad": pad,
                                          "recovery": recovery if cache in profiles else None,
                                          "unit": "micro_credit", "old": old, "new": new, "keep": keep,
                                          "saving_pct": round(100 * (1 - new["cost"] / old["cost"]), 3),
                                          "extra_rounds_vs_keep": max(0, math.ceil(delta / marginal))}))
            continue
        pairs.append((a, b))
    for cache in ("warm", "summary-miss", "cold"):
        for task in ("four", "one", "unused", "covered"):
            totals = [Counter(), Counter(), Counter()]
            for a, b in pairs:
                arms = [run(a, task, cache), run(b, task, cache), run(b, task, cache, False)]
                for total, arm in zip(totals, arms):
                    total.update(arm)
                if cache == "warm" and task == "four":
                    print(json.dumps({"project": a["project"], "unit": "micro_credit", "old": arms[0], "new": arms[1], "keep": arms[2]}))
            old, new, keep = totals
            gap = new["cost"] - keep["cost"]
            marginal = (keep["last_input"] - new["last_input"]) * (INPUT if cache == "cold" else CACHED)
            print(json.dumps({"unit": "micro_credit", "cache": cache, "task": task, "old": old, "new": new, "keep": keep,
                              "saving_pct": round(100 * (1 - new["cost"] / old["cost"]), 3),
                              "extra_rounds_vs_keep": max(0, math.ceil(gap / marginal)) if marginal > 0 else None}))


if __name__ == "__main__":
    main()
