"""Read-only local step review. Repeated actions are review candidates, never billed as savings."""
import argparse
import json
import re
import sqlite3
from collections import Counter, deque
from pathlib import Path

from compaction_usage import metrics

# Match the plan's step numbering. Do not copy shell output, reasoning or attachments into the sort.
PARTS = """
select m.id, json_extract(m.data,'$.summary'), json_extract(p.data,'$.type') as kind,
 case when json_extract(p.data,'$.type')='step-finish' then p.data end,
 json_extract(p.data,'$.tool'), json_extract(p.data,'$.state.status'),
 case when json_extract(p.data,'$.tool') not in ('write','edit','apply_patch')
      and json_type(p.data,'$.state.input')='object' then json_extract(p.data,'$.state.input') end,
 json_extract(p.data,'$.state.time'), json_extract(p.data,'$.state.metadata.exit'),
 case when json_extract(p.data,'$.tool')='read' and json_extract(p.data,'$.state.metadata.outputPath') is null
      then json_extract(p.data,'$.state.output') end
from message m join part p on p.message_id=m.id and p.session_id=m.session_id
where m.session_id=? and json_extract(m.data,'$.role')='assistant'
 and not ifnull(json_extract(m.data,'$.detached'),0)
 and kind in ('step-start','step-finish','tool','retry')
order by m.time_created,m.id,p.time_created,p.id
"""
SEARCH = {"code_refs", "code_symbol", "code_context", "grep", "glob", "fff_grep", "fff_multi_grep",
          "fff_find_files", "docs_lookup"}
WRITE = {"edit", "write", "apply_patch"}
SHELL = {"bash", "powershell", "shell"}
HINTS = {
    "check": r"\b(?:test|pytest|typecheck|tsc|lint|check|vitest)\b",
    "copy": r"\b(?:copy-item|cp|copy|backup|orig)\b",
    "remove": r"\b(?:remove-item|rm|del)\b",
    "temp": r"\b(?:temp|tmp|mktemp)\b",
    "search": r"\b(?:rg|grep|select-string|findstr)\b",
}


def tool_info(tool, state, raw_args, raw_time, code, output, n, prior, pages):
    args, time = json.loads(raw_args or "{}"), json.loads(raw_time or "{}")
    if not isinstance(time, dict):
        time = {}
    start, end = time.get("start"), time.get("end")
    name = tool if tool in SEARCH | WRITE | SHELL | {"read", "git", "run_code"} else "other"
    item = dict(tool=name, status=state if state in ("completed", "error", "running", "pending") else "unknown")
    if isinstance(start, int) and isinstance(end, int) and end >= start:
        item["tool_ms"] = end - start  # Can include waits and overlap. Never sum for approval or wall time.
    if name in SHELL:
        cmd = str(args.get("command", ""))
        item["hints"] = [k for k, pattern in HINTS.items() if re.search(pattern, cmd, re.I)]
        item["exit"] = code if isinstance(code, int) else None
        args = {k: v for k, v in args.items() if k != "description"}
    if name in WRITE:
        prior.clear()
        pages.clear()
    if not n or state != "completed" or "compacted" in time:
        return item
    # Prior visibility of a literal is only a lead. A broader search can reveal other callers.
    if name in {"grep", "fff_grep"} and not (args.get("or") or args.get("cursor")):
        word = args.get("pattern") or args.get("query")
        if isinstance(word, str) and re.fullmatch(r"[A-Za-z_]\w{3,127}", word):
            pattern = re.compile(r"\b" + word + r"\b")
            for prev, _, lines in reversed(pages):
                if prev < n and any(pattern.search(line) for line in lines):
                    item["literal_seen_at"] = prev
                    break
    if name in SEARCH | SHELL and args:
        key = (name, json.dumps(args, sort_keys=True))
        if key in prior and prior[key] < n:
            item["same_args_at"] = prior[key]
        if len(key[1]) <= 8192:
            prior[key] = n
            if len(prior) > 256:
                prior.pop(next(iter(prior)))
    if name == "read" and output:
        # Use persisted numbered text, not requested limits or just a short version tag.
        head, _, body = output.partition("<content>\n")
        if "<type>file</type>" in head and "\n</content>" in body:
            lines = {line for line in body.split("\n</content>", 1)[0].splitlines()
                     if re.match(r"^\d+: ", line) and not line.endswith("... (line truncated to 2000 chars)")}
            item["numbered_lines"] = len(lines)
            if args.get("expand"):
                item["expand"] = True
            for prev, header, rows in reversed(pages):
                if prev < n and head == header and lines & rows:
                    item.update(overlap_at=prev, same_lines=len(lines & rows))
                    break
            pages.append((n, head, lines))
    return item


def phase(n, evidence, action):
    if action is not None and n >= action:
        return "action" if n == action else "after"
    if evidence is not None:
        return "through_evidence" if n <= evidence else ("gap" if action else "after_evidence")
    return "before" if action else "unmarked"


def totals(steps):
    # Never zero-fill missing usage or silently combine currencies.
    known = [r["usage"] for r in steps if not r["usage"]["estimated"]]
    result = dict(estimated=len(steps) - len(known))
    for key in ("hit", "miss", "write", "output", "reasoning"):
        counts = [u[key] for u in known]
        result[key] = sum(counts) if len(steps) == len(known) and None not in counts else None
    units = {u["currency"] for u in known}
    if len(units) == 1 and None not in units and not result["estimated"] and all(u["cost"] is not None for u in known):
        result.update(currency=units.pop(), cost=sum(u["cost"] for u in known))
    return result


def audit(db, session, evidence=None, action=None):
    if (evidence or 0) < 0 or (action is not None and action <= (evidence or 0)):
        raise ValueError("expected 0 <= evidence < action")
    times = {}
    if db.execute("select 1 from sqlite_master where type='table' and name='flight_request'").fetchone():
        times = {(m, i): ms for m, i, ms in db.execute(
            "select message_id,id,json_extract(data,'$.durationMs') from flight_request where session_id=?", (session,))}
    result, unknown, pending = [], [], []
    prior, pages = {}, deque(maxlen=8)
    current, active = None, False
    for mid, summary, kind, raw, *call in db.execute(PARTS, (session,)):
        if current != mid or kind in ("retry", "step-start"):
            unknown.extend(tool_info(*c, None, prior, pages) for c in pending)
            pending = []
            active, current = kind == "step-start", mid
        if summary or kind == "retry" or (kind == "step-finish" and not active):
            prior.clear()
            pages.clear()
        if kind == "tool":
            pending.append(call)
        if kind != "step-finish":
            continue
        n = len(result) + 1
        step = json.loads(raw)
        usage = metrics(step, {})
        usage.pop("account_interval_ending_at_headers")
        ms = times.pop((mid, step.get("requestID")), None)
        calls = [tool_info(*c, n if active else None, prior, pages) for c in pending]
        if not active:
            unknown.extend(calls)
        result.append(dict(n=n, phase=phase(n, evidence, action), summary=bool(summary),
                           model_ms=ms, usage=usage, tools=calls if active else None))
        pending, active = [], False
    unknown.extend(tool_info(*c, None, prior, pages) for c in pending)
    if not result or max(evidence or 0, action or 0) > len(result):
        raise ValueError("No recorded steps or marker outside session")
    groups = {}
    for r in result:
        groups.setdefault(r["phase"], []).append(r)
    return dict(steps_by_phase={p: len(rows) for p, rows in groups.items()}, unmatched_flights=len(times),
                usage_by_phase={p: totals(rows) for p, rows in groups.items()},
                tools_by_phase={p: Counter(t["tool"] for r in rows for t in r["tools"] or [])
                                for p, rows in groups.items()},
                unassigned_tools=unknown, steps=result)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("db", type=Path)
    parser.add_argument("session")
    parser.add_argument("--evidence", type=int)
    parser.add_argument("--action", type=int)
    a = parser.parse_args()
    try:
        with sqlite3.connect(a.db.resolve().as_uri() + "?mode=ro", uri=True) as db:
            db.execute("pragma query_only=on")
            db.execute("begin")
            print(json.dumps(audit(db, a.session, a.evidence, a.action), allow_nan=False))
    except (ValueError, TypeError, sqlite3.Error, OSError):
        parser.error("check database, session, recorded step range and schema")
