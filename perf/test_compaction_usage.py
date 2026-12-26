import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from compaction_usage import audit, intervals


class Audit(unittest.TestCase):
    def setUp(self):
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.executescript("""
        create table message(id, session_id, time_created, data);
        create table part(id, session_id, message_id, time_created, data);
        create table context_compaction_block(session_id, request_id);
        insert into context_compaction_block values ('session','auto:2');
        """)
        self.db = db

    def test_recovery_and_unadopted_summary(self):
        db = self.db
        identifier = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"

        def add(n, hit, *, summary=False, estimated=False, cost=0, unit=None, other=False):
            session = "unrelated" if other else "session"
            msg = dict(role="assistant", summary=summary, parentID=str(n), modelID="test")
            db.execute("insert into message values(?,?,?,?)", (n, session, n, json.dumps(msg)))
            step = dict(type="step-finish", currency=unit, cost=cost, estimated=estimated,
                        tokens=dict(context=1000, output=3, reasoning=2, cache=dict(read=hit, miss=1000-hit, covered=1000)))
            if n == 3:
                step["requestID"] = identifier
            db.execute("insert into part values(?,?,?,?,?)", (n, session, n, n, json.dumps(step)))
            if not summary:
                read = {"type": "tool", "tool": "read",
                        "state": {"status": "completed", "input": {"filePath": "private.ts"}}}
                db.execute("insert into part values(?,?,?,?,?)", (n + 100, session, n, n, json.dumps(read)))

        add(1, 980)
        add(2, 0, summary=True, cost=0.05, unit="USD")
        add(3, 0, cost=0.01, unit="CNY")
        add(4, 500)
        add(5, 970)
        add(6, 100, summary=True, estimated=True)
        add(7, 0, summary=True, other=True)
        add(8, 950)
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / "sample.log"
            log.write_text('WARN requestID=' + identifier +
                           ' quota5h={"deltaPp":7.5,"intervalMs":5000} request.transport\n', encoding="utf8")
            result = audit(db, "session", intervals([log]))
        first, second = result
        self.assertEqual(first["first_two_miss"], 1500)
        self.assertEqual(first["first_ge95"], 3)
        self.assertEqual(first["priced"], {"USD": 0.05, "CNY": 0.01})
        self.assertEqual(first["following"][0]["account_interval_ending_at_headers"]["delta_pp"], 7.5)
        self.assertEqual(first["repeated_files"], 3)
        self.assertFalse(second["committed"])
        self.assertFalse(second["following"])
        self.assertIsNone(second["summary"][0]["hit"])
        self.assertIsNone(second["first_two_miss"])
        self.assertNotIn("private.ts", json.dumps(result))
        self.assertNotIn(identifier, json.dumps(result))

    def test_trigger_and_request_evidence_are_scoped_and_numeric(self):
        db = self.db
        db.execute("create table flight_request(id, message_id, session_id, provider_id, model_id, data)")
        marker = dict(type="compaction", auto=True, trigger=dict(source="preflight", count=403356, limit=400000,
                      step=399000, tool_tokens=4355, tail_tokens=1, extra="private"), duration_ms=44500,
                      tokens_before=280000, reused_snapshot=True, queue_ms=12)
        db.execute("insert into part values(1,'session','2',1,?)", (json.dumps(marker),))
        for n in range(2, 6):
            msg = dict(role="assistant", summary=n == 2, parentID=str(n), providerID="p", modelID="m",
                       time=dict(firstText=45210) if n == 3 else {})
            db.execute("insert into message values(?,?,?,?)", (n, "session", n, json.dumps(msg)))
            step = dict(type="step-finish", requestID=f"private-{n}",
                        tokens=dict(context=1000, cache=dict(covered=1000, read=1000-n, miss=n)))
            db.execute("insert into part values(?,?,?,?,?)", (n, "session", n, n, json.dumps(step)))
        capture = dict(status="captured", system=dict(change="unchanged"), tools=dict(change="rewrite"),
                       history=dict(change="rewind"), parameters="private", compacted=True, affinity="changed")
        for n, mid, session, model in [(3, 3, "session", "m"), (2, 2, "other", "m"),
                                        (4, 3, "session", "m"), (5, 5, "session", "other")]:
            data = dict(durationMs=230, firstEventMs=40, diagnostics=dict(capture=capture))
            db.execute("insert into flight_request values(?,?,?,?,?,?)",
                       (f"private-{n}", mid, session, "p", model, json.dumps(data)))
        result, = audit(db, "session", {})
        self.assertEqual(result["trigger"]["tool_tokens"], 4355)
        self.assertTrue(result["trigger"]["reused_snapshot"])
        self.assertEqual(result["trigger"]["duration_ms"], 44500)
        self.assertEqual(result["first_reply_text_ms"], 45209)
        self.assertEqual(result["summary_miss"], 2)
        self.assertEqual(result["first_three_miss"], 12)
        self.assertIsNone(result["summary"][0]["request"])
        first, second, third = result["following"]
        self.assertTrue(first["request"]["compressed"])
        self.assertEqual(first["request"]["prefix"]["tools"], "rewrite")
        self.assertEqual(first["request"]["first_event_ms"], 40)
        self.assertIsNone(second["request"])
        self.assertIsNone(third["request"])
        self.assertNotIn("private", json.dumps(result))
        db.execute("delete from flight_request")
        result, = audit(db, "session", {})
        self.assertIsNone(result["following"][0]["request"])
        self.assertEqual(result["first_three_miss"], 12)

    def test_uncertain_cache_and_short_recovery_are_not_free(self):
        for n, covered in [(2, 0), (3, 1000), (4, 800)]:
            msg = dict(role="assistant", summary=n == 2, parentID=str(n))
            self.db.execute("insert into message values(?,?,?,?)", (n, "session", n, json.dumps(msg)))
            step = dict(type="step-finish", tokens=dict(context=1000, cache=dict(covered=covered, read=0, miss=1000)))
            self.db.execute("insert into part values(?,?,?,?,?)", (n, "session", n, n, json.dumps(step)))
        window, = audit(self.db, "session", {})
        self.assertIsNone(window["summary_miss"])
        self.assertEqual(window["following"][0]["miss"], 1000)
        self.assertIsNone(window["following"][1]["miss"])
        self.assertIsNone(window["first_three_miss"])
        report = audit(self.db, "session", {}, totals=True)
        self.assertEqual(report["triggers"], {"unknown": 1})
        self.assertEqual(report["first_three_miss"], dict(known=0, missing=1, sum=None))

    def test_comparisons_are_paired_even_without_a_checkpoint(self):
        for n in range(1, 5):
            msg = dict(role="assistant", parentID=str(n))
            self.db.execute("insert into message values(?,?,?,?)", (n, "session", n, json.dumps(msg)))
            step = dict(type="step-finish", tokens=dict(context=1000), estimated=n == 3)
            if n <= 3:
                step["preflight"] = dict(context_plus_tail=200, projected=900 if n == 1 else 1050, tool_tokens=600)
            self.db.execute("insert into part values(?,?,?,?,?)", (n, "session", n, n, json.dumps(step)))
        report = audit(self.db, "session", {}, totals=True)
        self.assertFalse(report["events"])
        self.assertEqual(report["tool_preflight"], dict(paired=2, context_plus_tail_mae=800, projected_mae=75))
        self.assertIsNone(report["summary_miss"]["sum"])

    def test_message_buckets_and_step_limit(self):
        db = self.db
        for n in range(2, 6):
            msg = dict(role="assistant", summary=n == 2, parentID=str(n))
            db.execute("insert into message values(?,?,?,?)", (n, "session", n, json.dumps(msg)))
        for i, (n, hit, miss, write) in enumerate([(2, 900, 100, 0), (3, 100, 900, 0),
                                                 (3, 2900, 0, 100), (4, 920, 80, 0), (5, 960, 40, 0)]):
            step = dict(type="step-finish", tokens=dict(context=hit + miss + write,
                        input=miss, cache=dict(read=hit, write=write)))
            db.execute("insert into part values(?,?,?,?,?)", (i, "session", n, i, json.dumps(step)))
        result, = audit(db, "session", {})
        self.assertEqual(result["messages"][0]["hit_pct"], 75)
        self.assertEqual(result["first_ge90"], 2)
        self.assertEqual(result["first_ge95"], 2)
        self.assertEqual(result["first_message_ge90"], 2)
        self.assertEqual(result["first_message_ge95"], 3)
        self.assertEqual(result["first_two_message_miss"], 980)
        self.assertEqual(result["first_two_message_write"], 100)
        short, = audit(db, "session", {}, 1)
        self.assertTrue(short["messages"][0]["partial"])
        self.assertIsNone(short["messages"][0]["hit_pct"])


if __name__ == "__main__":
    unittest.main()
