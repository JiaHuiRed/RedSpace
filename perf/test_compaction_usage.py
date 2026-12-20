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
                        tokens=dict(context=1000, output=3, reasoning=2, cache=dict(read=hit, miss=1000-hit)))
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
