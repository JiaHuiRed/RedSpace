"""Local, read-only RedSpace compaction audit. No network, dependencies, source text or IDs in the output."""
import argparse
import json
import math
import re
import sqlite3
from collections import Counter
from pathlib import Path


def intervals(paths):
    # Only the two numerical observations are retained. A delta is account-wide, not a per-request charge.
    result = {}
    for path in paths:
        with path.open(encoding="utf8", errors="replace") as log:
            for line in log:
                if not line.rstrip().endswith(" request.transport") or " quota5h=" not in line:
                    continue
                identifier = re.search(r" requestID=([0-9a-fA-F-]{36}) ", line)
                pair = re.search(r' quota5h=\{"deltaPp":([0-9.eE+-]+),"intervalMs":([0-9]{1,16})\} ', line)
                if identifier and pair:
                    try:
                        delta = float(pair[1])
                    except ValueError:
                        continue
                    if 0 <= delta <= 100:
                        result[identifier[1]] = {"delta_pp": delta, "interval_ms": int(pair[2])}
    return result


# Ordered in one read snapshot. Tool arguments are used only as equality keys, never as return fields.
STEPS = """
select m.id, json_extract(m.data,'$.summary') as summary,
       json_extract(m.data,'$.error') is not null as failed,
       json_extract(m.data,'$.providerID') as provider, json_extract(m.data,'$.modelID') as model,
       case when json_extract(m.data,'$.summary') then exists (
         select 1 from context_compaction_block b where b.session_id=m.session_id
         and b.request_id='auto:'||json_extract(m.data,'$.parentID')) end as committed,
       json_extract(p.data,'$.type') as kind,
       case when json_extract(p.data,'$.type')='step-finish' then p.data end as step,
       json_extract(p.data,'$.tool') as tool, json_extract(p.data,'$.state.input.filePath') as path,
       json_extract(p.data,'$.state.input.name') as symbol, json_extract(p.data,'$.state.input.file') as file,
       json_extract(p.data,'$.state.input.scope') as scope
from message m left join part p on p.message_id=m.id and p.session_id=m.session_id
 and (json_extract(p.data,'$.type')='step-finish' or (json_extract(p.data,'$.type')='tool'
 and json_extract(p.data,'$.state.status')='completed' and json_extract(p.data,'$.tool') in ('read','code_symbol')))
where m.session_id=? and json_extract(m.data,'$.role')='assistant' and not ifnull(json_extract(m.data,'$.detached'),0)
order by m.time_created, m.id, p.time_created, p.id
"""


def hit_rate(hit, miss, write):
    if None not in (hit, miss, write) and min(hit, miss, write) >= 0 and hit + miss + write > 0:
        return math.floor(hit / (hit + miss + write) * 100 * 100 + 0.5) / 100


def aggregate(steps, partial):
    # The GUI sums the buckets within one assistant message before rounding. Never average percentages.
    buckets = {}
    for key in ("hit", "miss", "write"):
        counts = [step[key] for step in steps]
        buckets[key] = sum(counts) if not partial and None not in counts else None
    return dict(steps=len(steps), partial=partial, hit_pct=hit_rate(**buckets), **buckets)


def metrics(step, quota):
    usage = step.get("tokens") or {}
    cache = usage.get("cache") or {}
    estimated = bool(step.get("estimated"))
    total, hit, write, miss = (None,) * 4 if estimated else (
        usage.get("context"), cache.get("read"), cache.get("write", 0), cache.get("miss", usage.get("input")))
    ratio = hit_rate(hit, miss, write)
    unit = step.get("currency")
    return dict(input=total, hit=hit, write=write, miss=miss, hit_pct=ratio, output=usage.get("output"),
                reasoning=usage.get("reasoning"), estimated=estimated, cost=step.get("cost"),
                currency=unit if unit in ("USD", "CNY") else None,
                account_interval_ending_at_headers=quota.get(step.get("requestID")))


def audit(db, session, quota, limit=16):
    db.row_factory = sqlite3.Row
    seen, prior, windows = set(), set(), []
    previous = window = None
    for row in db.execute(STEPS, (session,)):
        if row["summary"] and (not windows or windows[-1]["id"] != row["id"]):
            window = dict(id=row["id"], committed=bool(row["committed"]) and not row["failed"],
                          before=previous, summary=[], following=[], repeated_files=0, repeated_symbols=0,
                          groups=[], last_id=None, partial=False,
                          model=(row["provider"], row["model"]), model_change=False, priced=Counter(),
                          unpriced_steps=0)
            windows.append(window)
            prior = seen.copy()
        if row["kind"] == "tool":
            key = (("read", row["path"]) if row["tool"] == "read" else
                   ("symbol", row["symbol"], row["file"], row["scope"]))
            if not key[1]:
                continue
            if window and window["committed"] and len(window["following"]) < limit and key in prior:
                window["repeated_files" if row["tool"] == "read" else "repeated_symbols"] += 1
            seen.add(key)
        if not row["step"]:
            continue
        item = metrics(json.loads(row["step"]), quota)
        if not row["summary"]:
            previous = item
            if not window or not window["committed"]:
                continue
            if len(window["following"]) >= limit:
                window["partial"] |= row["id"] == window["last_id"]
                continue
            if row["id"] != window["last_id"]:
                window["groups"].append([])
                window["last_id"] = row["id"]
            window["groups"][-1].append(item)
            window["model_change"] |= window["model"] != (row["provider"], row["model"])
        window["summary" if row["summary"] else "following"].append(item)
        if (not item["estimated"] and item["currency"] and isinstance(item["cost"], (int, float))
                and item["cost"] > 0 and math.isfinite(item["cost"])):
            window["priced"][item["currency"]] += item["cost"]
        else:
            window["unpriced_steps"] += 1
    for w in windows:
        groups = w.pop("groups")
        partial = w.pop("partial")
        del w["id"], w["model"], w["last_id"]
        w["messages"] = [aggregate(group, partial and i == len(groups) - 1) for i, group in enumerate(groups)]
        w["missing_summary_usage"] = not w["summary"]
        for prefix, items in (("", w["following"]), ("message_", w["messages"])):
            for threshold in (90, 95):
                w[f"first_{prefix}ge{threshold}"] = next(
                    (n for n, item in enumerate(items, 1)
                     if item["hit_pct"] is not None and item["hit_pct"] >= threshold), None)
            for key in ("miss", "write"):
                values = [item[key] for item in items[:2]]
                w[f"first_two_{prefix}{key}"] = sum(values) if len(values) == 2 and None not in values else None
    return windows


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("db", type=Path)
    parser.add_argument("session")
    parser.add_argument("--log", type=Path, action="append", default=[])
    parser.add_argument("--steps", type=int, default=16)
    args = parser.parse_args()
    if not 2 <= args.steps <= 128:
        parser.error("--steps must be between 2 and 128")
    with sqlite3.connect(args.db.resolve().as_uri() + "?mode=ro", uri=True) as db:
        db.execute("pragma query_only=on")
        rows = audit(db, args.session, intervals(args.log), args.steps)
        print(json.dumps(rows, ensure_ascii=False, indent=2, allow_nan=False))
