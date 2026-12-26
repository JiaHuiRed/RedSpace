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
       json_extract(m.data,'$.parentID') as parent,
       json_extract(m.data,'$.time.firstText') as first_text,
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


def count(value):
    return value if type(value) is int and 0 <= value <= 2**53 - 1 else None


def marker_metrics(marker):
    # No request text, identifiers or arbitrary provider metadata in exports.
    trigger = marker.get("trigger")
    if not isinstance(trigger, dict):
        trigger = {}
    source = trigger.get("source")
    if source not in ("provider", "preflight", "deferred", "overflow", "manual"):
        source = "manual" if marker.get("auto") is False else "overflow" if marker.get("overflow") else None
    keys = ("limit", "count", "context", "step", "tool_tokens", "tail_tokens")
    return dict(source=source, **{key: count(trigger.get(key)) for key in keys},
                **{key: count(marker.get(key)) for key in ("tokens_before", "tokens_after", "duration_ms", "queue_ms")},
                reused_snapshot=marker.get("reused_snapshot") if type(marker.get("reused_snapshot")) is bool else None)


def request_evidence(flights, row, step):
    # Join by the actual attempt, never by proximity. Rows may have expired.
    key = step.get("requestID")
    flight = flights.get(key) if isinstance(key, str) else None
    if not flight or flight[:3] != (row["id"], row["provider"], row["model"]):
        return None
    data = flight[3]
    capture = (data.get("diagnostics") or {}).get("capture") or {}
    evidence = dict(duration_ms=count(data.get("durationMs")), first_event_ms=count(data.get("firstEventMs")))
    if capture.get("status") != "captured":
        return evidence
    changes = {key: (capture.get(key) or {}).get("change") for key in ("system", "tools", "history")}
    changes["parameters"] = capture.get("parameters")
    evidence["prefix"] = {k: v if v in ("baseline", "append", "unchanged", "rewrite", "rewind") else None
                          for k, v in changes.items()}
    evidence["compressed"] = capture.get("compacted") is True or bool(capture.get("compression"))
    affinity = capture.get("affinity")
    evidence["affinity"] = affinity if affinity in ("baseline", "changed", "unchanged", "unknown") else None
    return evidence


def metrics(step, quota):
    usage = step.get("tokens") or {}
    cache = usage.get("cache") or {}
    estimated = bool(step.get("estimated"))
    total, hit, write, miss = (None,) * 4 if estimated else (
        usage.get("context"), cache.get("read"), cache.get("write", 0), cache.get("miss", usage.get("input")))
    # A zero placeholder for an unreported hit count is not a fully cold request.
    # Old positive reads predate covered. Invalid buckets never become savings.
    total = count(total)
    covered = count(cache.get("covered", total if count(hit) else None))
    if (not total or None in (count(hit), count(write), count(miss))
            or covered != total or hit + write + miss != total):
        hit = write = miss = None
    ratio = hit_rate(hit, miss, write)
    unit = step.get("currency")
    return dict(input=total, hit=hit, write=write, miss=miss, hit_pct=ratio, output=usage.get("output"),
                reasoning=usage.get("reasoning"), estimated=estimated, cost=step.get("cost"),
                currency=unit if unit in ("USD", "CNY") else None,
                account_interval_ending_at_headers=quota.get(step.get("requestID")))


def audit(db, session, quota, limit=16, *, totals=False):
    db.row_factory = sqlite3.Row
    markers = {}
    for mid, created, raw in db.execute(
            "select message_id, time_created, data from part where session_id=? and json_extract(data, '$.type')='compaction'",
            (session,)):
        marker = json.loads(raw)
        markers[mid] = (marker_metrics(marker), count(created) if marker.get("auto") is True else None)
    comparisons = baseline_error = projected_error = 0
    flights = {}
    if db.execute("select 1 from sqlite_master where type='table' and name='flight_request'").fetchone():
        flights = {rid: (mid, provider, model, json.loads(data)) for rid, mid, provider, model, data in db.execute(
            "select id, message_id, provider_id, model_id, data from flight_request where session_id=?", (session,))}
    seen, prior, windows = set(), set(), []
    previous = window = None
    for row in db.execute(STEPS, (session,)):
        if row["summary"] and (not windows or windows[-1]["id"] != row["id"]):
            trigger, started = markers.get(row["parent"], (None, None))
            window = dict(id=row["id"], committed=bool(row["committed"]) and not row["failed"],
                          trigger=trigger, first_reply_text_ms=None, before=previous, summary=[], following=[],
                          repeated_files=0, repeated_symbols=0,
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
        step = json.loads(row["step"])
        item = metrics(step, quota)
        item["request"] = request_evidence(flights, row, step)
        if not row["summary"]:
            # Compare only paired estimates recorded on an unchanged, billed request.
            plan = step.get("preflight")
            if totals and item["input"] and isinstance(plan, dict) and count(plan.get("tool_tokens")):
                baseline = count(plan.get("context_plus_tail"))
                projected = count(plan.get("projected"))
                if baseline is not None and projected is not None:
                    comparisons += 1
                    baseline_error += abs(baseline - item["input"])
                    projected_error += abs(projected - item["input"])
            previous = item
            if not window or not window["committed"]:
                continue
            # From automatic marker creation to the first visible response text. Never
            # use the next user turn to fill in a tool-only reply or a manual checkpoint.
            if not window["following"] and started is not None:
                first = count(row["first_text"])
                if first is not None and first >= started:
                    window["first_reply_text_ms"] = first - started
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
        # Disjoint buckets. The recovery window ends at the next summary, including
        # a failed attempt. Never fill short or partially measured windows with zero.
        for key, items, needed in (("summary_miss", w["summary"], 1),
                                   ("first_three_miss", w["following"][:3], 3)):
            values = [item["miss"] for item in items]
            w[key] = sum(values) if len(values) >= needed and None not in values else None
        for prefix, items in (("", w["following"]), ("message_", w["messages"])):
            for threshold in (90, 95):
                w[f"first_{prefix}ge{threshold}"] = next(
                    (n for n, item in enumerate(items, 1)
                     if item["hit_pct"] is not None and item["hit_pct"] >= threshold), None)
            for key in ("miss", "write"):
                values = [item[key] for item in items[:2]]
                w[f"first_two_{prefix}{key}"] = sum(values) if len(values) == 2 and None not in values else None
    if not totals:
        return windows

    def subtotal(key):
        values = [w[key] for w in windows if w[key] is not None]
        return dict(known=len(values), missing=len(windows) - len(values), sum=sum(values) if values else None)

    return dict(triggers=Counter((w["trigger"] or {}).get("source") or "unknown" for w in windows),
                summary_miss=subtotal("summary_miss"), first_three_miss=subtotal("first_three_miss"),
                tool_preflight=dict(paired=comparisons,
                                    context_plus_tail_mae=baseline_error / comparisons if comparisons else None,
                                    projected_mae=projected_error / comparisons if comparisons else None),
                events=windows)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("db", type=Path)
    parser.add_argument("session")
    parser.add_argument("--log", type=Path, action="append", default=[])
    parser.add_argument("--steps", type=int, default=16)
    parser.add_argument("--totals", action="store_true", help="include session totals and paired tool estimate errors")
    args = parser.parse_args()
    if not 2 <= args.steps <= 128:
        parser.error("--steps must be between 2 and 128")
    with sqlite3.connect(args.db.resolve().as_uri() + "?mode=ro", uri=True) as db:
        db.execute("pragma query_only=on")
        quota = intervals(args.log)
        db.execute("begin")
        rows = audit(db, args.session, quota, args.steps, totals=args.totals)
        print(json.dumps(rows, ensure_ascii=False, indent=2, allow_nan=False))
