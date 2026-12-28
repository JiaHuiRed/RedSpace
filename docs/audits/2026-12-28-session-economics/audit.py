"""RedSpace 200-session audit. Python 3.10+, standard library, read-only SQLite."""
import csv
import json
import os
import re
import sqlite3
import sys
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

END = 1798427129000  # 2026-12-28 11:05:29 +08:00
HERE = Path(__file__).resolve().parent
OLD = HERE.parent / "2026-12-26-session-token-compaction-analysis/session-token-report.txt"
WRITE = {"apply_patch", "edit", "write"}
CHECK = re.compile(r"\b(?:(?:bun|npm|pnpm|yarn)(?:\s+run)?\s+(?:test|typecheck|build|lint|check)|"
                   r"(?:npx|bunx)\s+(?:tsc|vitest|jest|playwright\s+test)|python(?:3)?\s+-m\s+(?:pytest|unittest)|"
                   r"(?:go|cargo|dotnet)\s+test|git\s+diff\s+--check|prettier\s+--check)\b", re.I)
CORRECT = re.compile(r"不对|不是这个意思|搞错|弄错|错了|不应该|还是不行|还是没|仍然没|依然没|没生效|没解决|没改|有问题|报错|又出错|说反了|漏了|搞反")
MODEL = {"deepseek-v4.1-flash": "D", "hy4-flash": "H", "deepseek-flash": "F",
         "gpt-6-luna": "L", "gpt-6.1-terra": "T", "gpt-6.2-sol": "S",
         "gpt-6.2-astra": "A2", "gpt-6.3-astra": "A"}
FIELDS = ("total", "ctx", "read", "write", "miss", "out", "reason", "new", "cny", "usd")


def q(xs, p=.5):
    a = sorted(x for x in xs if x is not None)
    if not a:
        return None
    k = (len(a) - 1) * p
    i = int(k)
    return a[i] + (a[min(i + 1, len(a) - 1)] - a[i]) * (k - i)


def by(xs, key):
    groups = defaultdict(list)
    for x in xs:
        groups[key(x) if callable(key) else x[key]].append(x)
    return groups


def totals(xs):
    return {k: sum(x[k] for x in xs) for k in FIELDS}


def union(intervals, start=0, end=END):
    result = 0
    for left, right in sorted(intervals):
        result += max(0, min(end, right) - max(start, left))
        start = max(start, right)
    return result / 1000


def read_db():
    path = Path(os.environ.get("REDCODE_DB", Path.home() / ".redcode/data/redcode.db"))
    con = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    con.execute("BEGIN")
    old = set(re.findall(r"diff=0 \| (ses_\w+)", OLD.read_text(encoding="utf-8")))
    assert len(old) == 150
    sessions = {}
    projects = {}
    for i, r in enumerate(con.execute("""
        SELECT id, parent_id, time_created, project_id, client, mode, version, agent,
               tokens_input,tokens_output,tokens_reasoning,tokens_cache_read,tokens_cache_write,
               cost_cny,cost_usd
        FROM session WHERE time_created<=? ORDER BY time_created DESC,id DESC LIMIT 200""", (END,)), 1):
        s = dict(r)
        s.update(sid=i, project=projects.setdefault(s.pop("project_id"), len(projects)+1),
                 main=not s["parent_id"], msgs=[], flights=[], blocks={}, old=s["id"] in old)
        sessions[s["id"]] = s
    assert len(sessions) == 200 and all(s["mode"] == "code" for s in sessions.values())
    ids = ",".join("?" for s in sessions)
    args = (*sessions, END)
    msgs = {}
    for r in con.execute(f"""
        SELECT id,session_id,data FROM message WHERE session_id IN ({ids}) AND time_created<=?
        ORDER BY session_id,time_created,id""", args):
        s = sessions[r["session_id"]]
        d = json.loads(r["data"])
        time = d["time"]
        if time["created"] > END:
            continue
        done = time.get("completed", END+1) <= END
        m = dict(id=r["id"], sid=s["sid"], main=s["main"], project=s["project"], user=d["role"]=="user",
                 start=time["created"], end=time["completed"] if done else None, parent=d.get("parentID"),
                 chunk=time.get("firstChunk"), first=time.get("firstText"), summary=d.get("summary") is True,
                 model=MODEL.get(d.get("modelID")), variant=d.get("variant", "-"), agent=d["agent"],
                 delivered=d.get("delivery")=="delivered", finish=d.get("finish") if done else None,
                 err=d.get("error", {}).get("name") if done else None, msgtotal=d.get("tokens", {}).get("total"),
                 tools=[], text=[], files=0, chars=0, real=False, correction=False, marker=None, step=None, patches=0)
        msgs[m["id"]] = m
        s["msgs"].append(m)
    for r in con.execute(f"""
        SELECT message_id,time_created,data FROM part
        WHERE session_id IN ({ids}) AND time_created<=?
          AND json_extract(data,'$.type') IN ('text','tool','patch','file','step-finish','compaction')
        ORDER BY session_id,time_created,id""", args):
        m = msgs[r["message_id"]]
        d = json.loads(r["data"])
        kind = d["type"]
        if kind == "step-finish":
            assert m["step"] is None and m["model"] and not d.get("estimated")
            u = d["tokens"]
            c = u["cache"]
            assert u["context"] == u["input"] + c["read"] + c["write"]
            assert u["total"] == u["context"] + u["output"] + u["reasoning"]
            m["step"] = dict(t=r["time_created"], req=d.get("requestID"), total=u["total"], ctx=u["context"],
                             read=c["read"], write=c["write"], covered=c.get("covered"), miss=u["input"],
                             out=u["output"], reason=u["reasoning"], new=u["total"]-c["read"],
                             cny=d["cost"] if d.get("currency")=="CNY" else 0,
                             usd=d["cost"] if d.get("currency")!="CNY" else 0,
                             preflight=d.get("preflight"), prefix=d.get("prefixTokens"), flight=None,
                             **{k:m[k] for k in ("id","sid","main","model","agent","variant","summary","start","end","project")})
        elif kind == "tool":
            state = d["state"]
            meta = state.get("metadata") or {}
            t = state["time"]
            inp = state.get("input", {})
            check = d["tool"]=="bash" and bool(CHECK.search(inp.get("command", "")))
            if t.get("end", END+1) <= END:
                m["tools"].append(dict(tool=d["tool"], start=t["start"], end=t["end"], state=state["status"],
                                       sec=(t["end"]-t["start"])/1000, error=state["status"]=="error",
                                       child=meta.get("sessionId"), bg=bool(meta.get("background")),
                                       exit=meta.get("exit"), blocked=bool(meta.get("blocked")), check=check,
                                       cut=bool(meta.get("truncated")), model=m["model"], main=m["main"], sid=m["sid"]))
        elif kind == "text" and not d.get("synthetic") and not d.get("ignored"):
            text = d["text"].strip()
            if m["user"]:
                m["real"] |= bool(text)
                m["chars"] += len(text)
                m["correction"] |= bool(CORRECT.search(text))
            elif text:
                m["text"].append(d["time"]["start"])
        elif kind == "file" and m["user"]:
            m["real"] = True
            m["files"] += 1
        elif kind == "patch":
            m["patches"] += 1
        elif kind == "compaction":
            m["marker"] = d
    for r in con.execute(f"""
        SELECT session_id,request_id,committed_at FROM context_compaction_block
        WHERE session_id IN ({ids}) AND committed_at<=?""", args):
        blocks = sessions[r["session_id"]]["blocks"]
        assert r["request_id"] not in blocks
        blocks[r["request_id"]] = r["committed_at"]
    previous, dispatched = {}, set()
    for r in con.execute(f"""
        SELECT id,session_id,message_id,provider_id,model_id,time_created,data FROM flight_request
        WHERE session_id IN ({ids}) AND time_created<=? ORDER BY time_created,id""", args):
        d = json.loads(r["data"])
        diag = d["diagnostics"]
        bucket = (r["session_id"], r["provider_id"], r["model_id"], diag["runtime"])
        prior = previous.get(bucket)
        previous[bucket] = r["id"]
        earlier = r["message_id"] in dispatched
        dispatched.add(r["message_id"])
        if "durationMs" not in d or r["time_created"] + d["durationMs"] > END:
            continue
        m = msgs[r["message_id"]]
        capture = diag.get("capture", {})
        f = dict(t=r["time_created"], model=MODEL[r["model_id"]], sec=d["durationMs"]/1000,
                 evt=d["firstEventMs"]/1000 if "firstEventMs" in d else None,
                 content=d["diagnostics"].get("firstContentMs"), header=d["diagnostics"].get("responseHeadersMs"),
                 state=d["outcome"], id=m["id"], sid=m["sid"], main=m["main"], summary=m["summary"],
                 bucket=bucket, earlier=earlier, read=d.get("cacheRead"),
                 previous=prior if prior==capture.get("previousRequestID") else None,
                 stable=capture.get("parameters")==capture.get("affinity")=="unchanged",
                 variant=m["variant"], project=m["project"], prefix=d.get("prefix", {}), linked=False)
        a = m["step"]
        if a and a["req"] == r["id"]:
            assert f["state"] == "completed" and a["ctx"] == d["input"] and a["miss"] == d["cacheMiss"]
            a["flight"] = f
            f.update(linked=True, ctx=a["ctx"], gen=a["out"]+a["reason"])
        sessions[r["session_id"]]["flights"].append(f)
    # Current session counters have no history. Remove only bookings later than END.
    after = defaultdict(Counter)
    for r in con.execute(f"""
        SELECT session_id,data FROM part WHERE session_id IN ({ids}) AND time_created>?
        AND json_extract(data,'$.type')='step-finish'""", args):
        d = json.loads(r["data"])
        u = d["tokens"]
        after[r["session_id"]].update(input=u["input"], output=u["output"], reasoning=u["reasoning"],
                                      cache_read=u["cache"]["read"], cache_write=u["cache"]["write"],
                                      cny=d["cost"] if d.get("currency")=="CNY" else 0,
                                      usd=d["cost"] if d.get("currency")!="CNY" else 0)
    con.close()
    for s in sessions.values():
        s["msgs"].sort(key=lambda m:(m["start"],m["id"]))
        s["steps"] = sorted([m["step"] for m in s["msgs"] if m["step"]], key=lambda a:a["t"])
        s["tools"] = [t for m in s["msgs"] for t in m["tools"]]
        s["marks"] = [m for m in s["msgs"] if m["marker"]]
        s.update(totals(s["steps"]))
        extra = after[s["id"]]
        assert all(s[k] + extra[col] == s["tokens_"+col] for k,col in
                   zip(("miss","out","reason","read","write"),("input","output","reasoning","cache_read","cache_write")))
        assert all(abs(s[k]+extra[k]-(s["cost_"+k] or 0)) < 1e-6 for k in ("cny","usd"))
    return list(sessions.values())


def episodes(s):
    # A real input after a terminal reply/error begins a new job. A mid-turn input
    # stays with the running job. Synthetic notifications never open one.
    jobs = []
    terminal = None
    for m in s["msgs"]:
        if m["real"] and (not jobs or (terminal and terminal <= m["start"])):
            jobs.append(dict(jid=f'{s["sid"]:03}.{len(jobs)+1:02}', sid=s["sid"], project=s["project"],
                             start=m["start"], msgs=[], children=[], client=s["client"]))
            terminal = None
        j = jobs[-1]
        j["msgs"].append(m)
        m["job"] = j["jid"]
        if not m["user"] and not m["summary"]:
            terminal = m["end"] if m["finish"]=="stop" or m["err"] else None
    return jobs


def attach(sessions):
    roots = {s["id"]:s for s in sessions if s["main"]}
    for s in roots.values():
        s["jobs"] = episodes(s)
    for child in (s for s in sessions if not s["main"]):
        s = roots[child["parent_id"]]
        matches = [j for j in s["jobs"] for m in j["msgs"] for t in m["tools"]
                   if t["tool"]=="task" and (t["child"]==child["id"] or
                      (not t["child"] and t["start"]==child["time_created"] and not child["total"]))]
        assert len(matches)==1
        matches[0]["children"].append(child)
    jobs = [j for s in roots.values() for j in s["jobs"]]
    for s in roots.values():
        for i,j in enumerate(s["jobs"]):
            following = s["jobs"][i+1:i+2]
            j["next"] = following[0]["msgs"][0] if following else None
            summarize(j)
    assert totals(jobs)["total"] == totals(sessions)["total"]
    return jobs


def summarize(j):
    users = [m for m in j["msgs"] if m["real"]]
    assistants = [m for m in j["msgs"] if not m["user"] and not m["summary"]]
    steps = [m["step"] for m in j["msgs"] if m["step"]]
    main = [a for a in steps if not a["summary"]]
    tools = [t for m in j["msgs"] for t in m["tools"]]
    children = j["children"]
    team = steps + [a for s in children for a in s["steps"]]
    alltools = tools + [t for s in children for t in s["tools"]]
    j.update(totals(team))
    start = j["start"]
    last = assistants[-1] if assistants else {}
    status = (last.get("err") or ("reply" if last.get("finish")=="stop" and last["text"] else
              "blank" if last.get("finish")=="stop" else "open" if not last.get("end") else "other"))
    end = last.get("end") or END
    stamps = [t for m in assistants for t in m["text"] if start<=t<=end]
    chunks = [m["chunk"] for m in assistants if m["chunk"] and start<=m["chunk"]<=end]
    gaps = [(m["end"]-m["start"])/1000 for m in assistants if m["end"]]
    model = assistants[0]["model"] if assistants else "-"
    writes = [t for t in alltools if t["tool"] in WRITE]
    tooltypes = Counter(t["tool"] for t in alltools)
    category = ("delegate" if children else "edit" if writes else "shell" if tooltypes["bash"] else
                "inspect" if tools else "plain")
    intervals = [(t["start"],t["end"]) for t in tools]
    questions = [(t["start"],t["end"]) for t in tools if t["tool"]=="question"]
    actors = [m for m in j["msgs"] if not m["user"]]
    active = [(m["start"],m["end"] or END) for m in actors]
    childactive = [(m["start"],m["end"] or END) for s in children for m in s["msgs"] if not m["user"]]
    nextmsg = j["next"]
    j.update(status=status,end=end,nuser=len(users),files=sum(m["files"] for m in users),chars=users[0]["chars"],
             model=model,variant=assistants[0]["variant"] if assistants else "-",mixed=int(len({a["model"] for a in assistants})>1),
             steps=len(steps),substeps=len(team)-len(steps),subtotal=sum(s["total"] for s in children),
             subnew=sum(s["new"] for s in children),sub=len(children),category=category,
             comp=sum(a["summary"] for a in steps),ctx0=main[0]["ctx"] if main else None,
             afterreply=sum(a["total"] for a in team if a["t"]>end),
             wall=(end-start)/1000 if last.get("end") else None,
             chunk=(min(chunks)-start)/1000 if chunks else None, text=(min(stamps)-start)/1000 if stamps else None,
             finaltext=(min(last["text"])-start)/1000 if last.get("text") else None,
             overnight=int(max(gaps,default=0)>=3600),
             toolsec=union(intervals,start,end),qsec=union(questions,start,end),active=union(active,start,end),
             overlap=union(active)+union(childactive)-union(active+childactive),
             tools=len(tools),subtools=len(alltools)-len(tools),errors=sum(t["error"] for t in alltools),
             edits=len(writes),editerr=sum(t["error"] for t in writes),
             patches=sum(m["patches"] for m in actors),shell=tooltypes["bash"],
             nonzero=sum(t["tool"]=="bash" and t["exit"] not in (None,0) for t in alltools),
             checks=sum(t["check"] for t in alltools),green=sum(t["check"] and t["exit"]==0 for t in alltools),
             questions=tooltypes["question"],visits=tooltypes["webqa_webqa_interact"]+tooltypes["webqa_webqa_screenshot"],
             follow=(nextmsg["start"]-end)/1000 if nextmsg and last.get("end") else None,
             correction=int(nextmsg["correction"]) if nextmsg else None)


def compressions(sessions):
    events = []
    for s in sessions:
        marks = s["marks"]
        assert len(marks)==len(s["blocks"])
        for i,m in enumerate(marks):
            d = m["marker"]
            t = m["start"]
            commit = s["blocks"]["auto:"+m["id"]]
            summaries = [x["step"] for x in s["msgs"] if x["summary"] and x["parent"]==m["id"]]
            assert len(summaries)==1 and summaries[0] and d["native"]
            a = summaries[0]
            lo = marks[i-1]["start"] if i else 0
            hi = marks[i+1]["start"] if i+1<len(marks) else END+1
            before = [x for x in s["steps"] if x["t"]<t]
            gap = [x for x in before if x["t"]>=lo]
            prev = next((x for x in reversed(before) if not x["summary"]),None)
            tail = [x for x in s["steps"] if commit<=x["start"]<hi and not x["summary"]]
            assert t<=a["t"]<=commit and prev
            e: dict = dict(sid=s["sid"], job=m["job"], seq=i+1, model=a["model"], auto=int(d["auto"]),
                     trigger=int("trigger" in d), before=d["tokens_before"], after=d["tokens_after"],
                     drop=d["tokens_before"]-d["tokens_after"], sec=d["duration_ms"]/1000,
                     elapsed=(commit-t)/1000, gap=totals(gap)["total"], gapsteps=len(gap), gapnew=totals(gap)["new"],
                     remaining=len(tail), tailtotal=totals(tail)["total"], cny=a["cny"], usd=a["usd"])
            for key,x in zip(("prev","summary","r1","r2"),(prev,a,*tail[:2])):
                for col in ("ctx","read","miss","total","model"):
                    e[key+"_"+col] = x[col]
                e[key+"_sec"] = x["flight"]["sec"] if x["flight"] else None
            if tail:
                e.update(pair=a["miss"]+tail[0]["miss"], delta=prev["ctx"]-tail[0]["ctx"],
                         r1_wait=(tail[0]["start"]-commit)/1000, pair_cny=a["cny"]+tail[0]["cny"])
            events.append(e)
    return events


def models(sessions):
    rows = []
    steps = by([a for s in sessions for a in s["steps"]], "model")
    tools = by([t for s in sessions for t in s["tools"]], "model")
    flights = by([f for s in sessions for f in s["flights"]], "model")
    messages = by([m for s in sessions for m in s["msgs"] if not m["user"]], "model")
    for k, a in steps.items():
        f = flights[k]
        ok = [x for x in f if x["state"]=="completed"]
        bad = [x for x in f if x["state"]=="failed"]
        failures = {x["id"] for x in bad}
        calls = tools[k]
        edits = [x for x in calls if x["tool"] in WRITE]
        shell = [x for x in calls if x["tool"]=="bash" and x["exit"] is not None]
        similar = [x for x in ok if x["linked"] and x["main"] and not x["summary"]
                   and 50000<=x["ctx"]<200000 and 100<=x["gen"]<500]
        row: dict = dict(model=k, roots=len({x["sid"] for x in a if x["main"]}),
                   children=len({x["sid"] for x in a if not x["main"]}),
                   steps=len(a), rootsteps=sum(x["main"] for x in a), **totals(a),
                   summaries=sum(x["summary"] for x in a), calls=len(calls), errors=sum(x["error"] for x in calls),
                   edits=len(edits), editerrors=sum(x["error"] for x in edits),
                   exits=len(shell), nonzero=sum(x["exit"]!=0 for x in shell),
                   completed=len(ok), failed=len(bad), cancelled=sum(x["state"]=="cancelled" for x in f),
                   failedmsgs=len(failures), recovered=len(failures & {x["id"] for x in a}),
                   linked=sum(x["linked"] for x in ok), slow=sum(x["sec"]>=60 for x in ok))
        for key, values in (
            ("chunk", [(m["chunk"]-m["start"])/1000 for m in messages[k] if m["step"] and m["chunk"]]),
            ("event", [x["evt"] for x in ok if x["evt"] is not None]),
            ("request", [x["sec"] for x in ok]),
            ("content", [x["content"]/1000 for x in ok if x["content"] is not None]),
            ("headers", [x["header"]/1000 for x in ok if x["header"] is not None]),
            ("similar", [x["sec"] for x in similar]),
            ("similar_event", [x["evt"] for x in similar]),
            ("similar_gen", [x["gen"] for x in similar]),
        ):
            row[key+"_n"] = len(values)
            for p in (50,90,95,99):
                row[f"{key}_p{p}"] = q(values,p/100)
        rows.append(row)
    return sorted(rows,key=lambda r:-r["steps"])


def cache_windows(sessions, regular):
    # A predecessor in the prefix ledger need not be the previous booked step.
    # Require both edges, including intervening attempts with no usable token counts.
    def hot(a):
        return a["ctx"]>0 and .95*a["ctx"] <= a["read"] <= a["ctx"]

    def linked(a,b):
        x,y = a["flight"],b["flight"]
        return (x and y and x["bucket"]==y["bucket"] and x["t"]<y["t"]
                and y["previous"]==a["req"] and not y["earlier"]
                and x["read"]==a["read"] and y["read"]==b["read"])

    ordinary = {a["id"] for a in regular}
    large, drops, exact, pairs = [], [], [], []
    for s in sessions:
        cases, controls = [], []
        steps = s["steps"]
        for i,a in enumerate(steps):
            f = a["flight"]
            if a["id"] not in ordinary or not f or not f["stable"]:
                continue
            if tuple(f["prefix"].get(k) for k in ("system","tools","history")) != ("unchanged","unchanged","append"):
                continue
            if a["ctx"]>=50000:
                large.append(a)
            if i+1>=len(steps):
                continue
            p,n = steps[i-1],steps[i+1]
            if n["summary"] or n["model"]!=a["model"] or not hot(p) or not hot(n):
                continue
            row = dict(ctx=a["ctx"], growth=a["ctx"]-p["ctx"], gap=f["t"]-p["t"], evt=f["evt"],
                       duration=f["sec"], miss=a["miss"], model=a["model"], variant=a["variant"], bucket=f["bucket"])
            drop = a["miss"]>=50000 and f["read"]==0
            if drop:
                drops.append(row)
            if not linked(p,a) or not linked(a,n) or row["growth"]<0 or row["gap"]<0:
                continue
            if drop:
                exact.append(row)
            if row["evt"] is not None:
                if drop:
                    cases.append(row)
                elif hot(a) and a["miss"]<50000:
                    controls.append(row)
        for a in cases:
            pool = [b for b in controls if b["bucket"]==a["bucket"] and b["variant"]==a["variant"]
                    and abs(b["ctx"]-a["ctx"])<=.1*a["ctx"] and abs(b["growth"]-a["growth"])<=1000
                    and abs(b["gap"]-a["gap"])<=10000]
            if pool:
                control = min(pool,key=lambda b:(abs(b["ctx"]-a["ctx"]),abs(b["growth"]-a["growth"])))
                controls.remove(control)
                pairs.append((a,control))
    print("append ctx>=50k / miss>=50k",len(large),sum(a["miss"]>=50000 for a in large))
    for name,rows in (("booked",drops),("consecutive",exact)):
        print(name,len(rows),Counter(a["model"] for a in rows),len({a["bucket"][0] for a in rows}),
              "miss/growth/gap<10s",sum(a["miss"] for a in rows),sum(a["growth"] for a in rows),
              sum(0<=a["gap"]<10000 for a in rows))
    print("matched",len(pairs),Counter(a["model"] for a,b in pairs),len({a["bucket"][0] for a,b in pairs}))
    for key in ("ctx","growth","miss","evt","duration"):
        print(key,"case/control/paired delta p50, positive",q([a[key] for a,b in pairs]),
              q([b[key] for a,b in pairs]),q([a[key]-b[key] for a,b in pairs]),sum(a[key]>b[key] for a,b in pairs))


def breakdown(sessions, jobs):
    stages = defaultdict(list)
    days = defaultdict(list)
    price = Counter()
    for s in sessions:
        prev = None
        for a in s["steps"]:
            if a["summary"]:
                key = "summary"
            elif not prev:
                key = "first"
            elif prev["summary"]:
                key = "resume"
            elif prev["model"] != a["model"]:
                key = "switch"
            else:
                gap = (a["start"] - prev["t"]) / 60000
                key = "60m+" if gap >= 60 else "10-60m" if gap >= 10 else "regular"
            stages[key].append(a)
            prev = a
            stamp = datetime.fromtimestamp(a["t"]/1000, timezone(timedelta(hours=8)))
            days[stamp.date()].append(a)
            if a["model"] == "D":
                peak = stamp.weekday()<5 and (9<=stamp.hour<12 or 14<=stamp.hour<18)
                parts = {k:a[k]*rate*(2 if peak else 1)/1e6 for k,rate in
                         (("read",0.02),("miss",1),("out",4),("reason",4))}
                assert abs(sum(parts.values()) - a["cny"]) < 1e-8
                price.update(parts)
    print("D CNY", dict(price))
    print("stage n miss p50 p95 large_n large_miss")
    for key,rows in stages.items():
        miss = [a["miss"] for a in rows]
        large = [v for v in miss if v>=50000]
        print(key,len(rows),sum(miss),q(miss),q(miss,.95),len(large),sum(large))
    print("large regular inputs: system/tools/history", Counter(
        tuple(a["flight"]["prefix"].get(k) for k in ("system","tools","history")) if a["flight"] else None
        for a in stages["regular"] if a["miss"]>=50000))
    cache_windows(sessions, stages["regular"])
    print("date steps total non-read summaries")
    for day,rows in sorted(days.items()):
        print(day,len(rows),sum(a["total"] for a in rows),sum(a["new"] for a in rows),sum(a["summary"] for a in rows))
    replies = [j for j in jobs if j["status"]=="reply"]
    for model,rows in by(replies, "model").items():
        work = [j for j in rows if j["tools"]]
        first = [(min(t["start"] for m in j["msgs"] for t in m["tools"])-j["start"])/1000 for j in work]
        print(model, "tools n/p50/p90/final-only", len(work), q(first), q(first,.9),
              sum(j["text"]==j["finaltext"] for j in work))
        checks = Counter()
        for j in rows:
            if j["category"] != "edit":
                continue
            calls = [t for m in j["msgs"] for t in m["tools"]]
            tests = sorted((t for t in calls if t["check"] and t["exit"] is not None),key=lambda t:t["end"])
            if tests:
                checks["n"] += 1
                checks["first_ok"] += int(tests[0]["exit"]==0)
                checks["last_ok"] += int(tests[-1]["exit"]==0)
                checks["recovered"] += int(tests[0]["exit"]!=0 and tests[-1]["exit"]==0)
            if j["editerr"]:
                last = max((t for t in calls if t["tool"] in WRITE),key=lambda t:t["start"])
                checks["edit_ended_ok"] += int(not last["error"])
        print(model, "direct edits", dict(checks))


def export(path, rows):
    cols = list(dict.fromkeys(k for r in rows for k in r))
    with path.open("w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=cols, lineterminator="\n")
        w.writeheader()
        for row in rows:
            w.writerow({k:round(v,8) if isinstance(v,float) else v for k,v in row.items()})


def evidence(sessions, jobs, events, directory):
    export(directory/"models.csv", models(sessions))
    export(directory/"tasks.csv", [{k:v for k,v in j.items() if k not in
           ("msgs","children","start","end","next")} for j in jobs])
    export(directory/"compactions.csv", events)
    export(directory/"sessions.csv", [dict(sid=s["sid"], parent=next((p["sid"] for p in sessions if
           p["id"]==s["parent_id"]),None), project=s["project"], client=s["client"], old=int(s["old"]),
           steps=len(s["steps"]), tools=len(s["tools"]), tasks=len(s.get("jobs",[])), comp=len(s["marks"]),
           models="+".join(sorted({x["model"] for x in s["steps"]})), peak=max((x["ctx"] for x in s["steps"]),default=0),
           **totals(s["steps"])) for s in sessions])


if __name__ == "__main__":
    sessions = read_db()
    jobs = attach(sessions)
    events = compressions(sessions)
    print(len(sessions), "sessions,", len(jobs), "jobs,", len(events), "compactions;", totals(sessions))
    print(Counter(j["status"] for j in jobs))
    breakdown(sessions, jobs)
    if len(sys.argv)>1:
        evidence(sessions, jobs, events, Path(sys.argv[1]))
