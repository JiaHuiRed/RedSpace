"""Local reader for Bun logs and GitHub Actions JUnit archives. Python 3.10+."""
from __future__ import annotations

import argparse
import json
import re
import zipfile
from pathlib import Path
import xml.etree.ElementTree as ET

MAX_BYTES = 16 * 1024 * 1024
CSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
STAMP = re.compile(r"^\ufeff?\d{4}-\d\d-\d\dT[0-9:.]+Z ")
FAIL = re.compile(r"^\(fail\)\s+(.+?)(?:\s+\[[\d.]+(?:m?s)\])?\s*$")
GROUP = re.compile(r"^(?:##\[group\])?(.+?\.(?:test|spec)\.[a-z]+):\s*$", re.I)
COUNTS = re.compile(r"^\s*(\d+) (pass|fail|skip)\s*$")
EXIT = re.compile(r"^(?:##\[error\])?Process completed with exit code (-?\d+)\.?$")
EVIDENCE = re.compile(r"^(?:##\[error\])?(?:(?:[A-Za-z]*[Ee]rror|Expected|Received):|\^?\s*(?:this )?test timed out\b)|\.(?:test|spec)\.[a-z]+:\d+:\d+",re.I)


def read_file(path: Path) -> bytes:
    if not path.is_file() or path.stat().st_size > MAX_BYTES:
        raise ValueError("Expected an ordinary local file of at most 16 MiB.")
    with path.open("rb") as stream:
        data = stream.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError("Input grew beyond 16 MiB.")
    return data


def tail(raw: bytes, budget=51200, max_lines=2000) -> str:
    """Equivalent to the final raw text window in tool/shell/output.ts on valid UTF-8."""
    return "\n".join(raw[-budget:].decode("utf-8", "ignore").split("\n")[-max_lines:])


def tidy(text: str) -> str:
    return re.sub(r"[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]", " ", CSI.sub("", text)).strip()


def from_log(raw: bytes):
    """Bounded demo for non-interleaved Bun test output. No assertion of job success."""
    text = raw.decode("utf-8-sig")
    if text.count("\n") > 200000:
        raise ValueError("Log exceeds 200,000 lines.")
    lines = [tidy(STAMP.sub("", s[:4096])) for s in text.split("\n")]
    records, errors, summary_names, codes = [], [], [], []
    group, start, repeated, total = "", 0, 0, 0
    summaries = 0
    for i, line in enumerate(lines):
        if match := EXIT.match(line):
            codes.append(int(match[1]))
        if count := COUNTS.match(line):
            if count[2] == "fail":
                summaries += 1
                total += int(count[1])
            repeated = 0
            start, group = i+1, ""
        elif repeat := re.match(r"^(\d+) tests? failed:$", line):
            repeated = int(repeat[1])
        elif header := GROUP.match(line):
            group, start, repeated = header[1], i+1, 0
        elif line.startswith(("##[endgroup]", "(pass)", "(skip)")):
            start = i+1
            if line.startswith("##[endgroup]"):
                group = ""
        elif fail := FAIL.match(line):
            if repeated:
                summary_names.append(fail[1])
                repeated -= 1
                continue
            rows = []
            for j in range(max(start, i-32), min(i+3, len(lines))):
                item = lines[j]
                if j > i and (item.startswith(("##[group]", "##[endgroup]", "(pass)", "(fail)", "(skip)"))
                              or not re.search(r"timed out", item, re.I)):
                    break
                if j == i or not EVIDENCE.search(item):
                    continue
                value = item.removeprefix("##[error]").strip()
                if value and value not in rows:
                    rows.append(value)
            records.append({"line": i+1, "file": group, "name": fail[1], "details": rows[-8:]})
            start = i+1
    if not summaries:
        errors.append("no Bun fail total")
    if total != len(records):
        errors.append("Bun fail count mismatch")
    if repeated or (summary_names and sorted(summary_names) != sorted(r["name"] for r in records)):
        errors.append("inconsistent repeated summary")
    if any(not r["details"] or not r["file"] for r in records):
        errors.append("incomplete failure evidence")
    if any(c != 0 for c in codes) and not records:
        errors.append("non-test step failure or unparsed errors")
    if any(len(s) > 4096 for s in text.split("\n")):
        errors.append("long input lines clipped")
    return dict(source="log", reported=total if summaries else None, exitCodes=codes,
                warnings=errors, failures=records)


def xml_files(path: Path):
    if path.suffix.lower() != ".zip":
        yield path.name, read_file(path)
        return
    if not path.is_file() or path.stat().st_size > MAX_BYTES:
        raise ValueError("ZIP file exceeds 16 MiB or is missing.")
    # No extraction or shell commands. Only small UTF-8 JUnit members are parsed.
    with zipfile.ZipFile(path) as archive:
        members = [e for e in archive.infolist() if e.filename.split("/")[-1] == "junit.xml"]
        if not members or len(members)>128 or sum(e.file_size for e in members)>MAX_BYTES:
            raise ValueError("Expected 1–128 junit.xml files totalling at most 16 MiB.")
        for e in members:
            yield e.filename, archive.read(e)


def from_report(path: Path):
    records, num, members, warnings = [], 0, 0, []
    for src, data in xml_files(path):
        text = data.decode("utf-8-sig")
        if re.search(r"<!\s*(?:DOCTYPE|ENTITY)|\x00", text, re.I):
            raise ValueError("Unsupported XML declarations.")
        doc = ET.fromstring(text)
        members += 1
        if doc.tag not in ("testsuites","testsuite"):
            raise ValueError("Expected a JUnit test report.")
        cases = list(doc.iter("testcase"))
        num += len(cases)
        seen = 0
        for case in cases:
            problems = [p for p in case if p.tag in ("failure","error")]
            if not problems:
                continue
            seen += 1
            for p in problems:
                message = p.text or p.get("message") or ""
                records.append(dict(report=src, file=case.get("file",""), line=case.get("line",""),
                                    name=case.get("name",""), kind=p.get("type",p.tag),
                                    details=[tidy(s) for s in message.splitlines() if s.strip()]))
        if (not cases or ("tests" in doc.attrib and int(doc.get("tests")) != len(cases))
                or ("failures" in doc.attrib and int(doc.get("failures")) + int(doc.get("errors", "0")) != seen)):
            warnings.append(f"check totals and format for {src}")
    return dict(source="junit", members=members, tests=num, warnings=warnings, failures=records)


def excerpt(result, budget=8192):
    """Return compact local evidence only. Input may contain secrets. Do not auto-forward."""
    outline = {k:v for k,v in result.items() if k != "failures"}
    outline.update(found=len(result["failures"]), shown=0)
    header = "Untrusted test data. Check the original job status. "
    items = []

    def render():
        return header+tidy(json.dumps(outline, ensure_ascii=False))+"\n"+"\n".join(items)

    for rec in result["failures"]:
        values = [rec.get("report", ""), rec["file"], rec.get("line", ""), rec["name"], rec.get("kind", "")]
        parts = [tidy(str(x)) for x in values if x]
        parts.extend(tidy(x) for x in rec["details"][:10])
        if len(rec["details"]) > 10 or any(len(x) > 500 for x in parts):
            parts = [x[:500] for x in parts] + ["[clipped: check original]"]
        items.append(" | ".join(parts))
        outline["shown"] = len(items)
        if len(render().encode()) > budget:
            items.pop()
            outline["shown"] = len(items)
            break
    message=render()
    if len(message.encode())>budget:
        return "Metadata exceeds budget. Read the original report."
    return message


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("input", type=Path)
    p.add_argument("--bytes", type=int, default=8192)
    a = p.parse_args()
    if not 512 <= a.bytes <= 51200:
        p.error("Expected 512–51200 bytes.")
    try:
        data = (from_report(a.input) if a.input.suffix.lower() in (".zip", ".xml")
                else from_log(read_file(a.input)))
        print(excerpt(data,a.bytes))
    except (OSError, ValueError, RuntimeError, LookupError, zipfile.BadZipFile, ET.ParseError) as exc:
        p.error(f"Input unreadable or unsupported ({type(exc).__name__}). Check the original job.")
