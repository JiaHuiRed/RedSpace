import json
import sqlite3
import unittest

from decision_usage import audit


class DecisionReview(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.executescript("""
        create table message(id, session_id, time_created, data);
        create table part(id integer primary key, session_id, message_id, time_created, data);
        create table flight_request(message_id, id, session_id, data);
        insert into message values ('m','s',0,'{"role":"assistant"}');
        insert into flight_request values ('m','r1','s','{"durationMs":300}');
        insert into flight_request values ('other','r2','s','{"durationMs":600}');
        """)
        self.n = 0

    def part(self, kind, **fields):
        self.db.execute("insert into part values(null,'s','m',0,?)", (json.dumps(dict(type=kind, **fields)),))

    def step(self, *calls, **usage):
        self.part("step-start")
        for name, args, output in calls:
            self.part("tool", tool=name, state=dict(status="completed", input=args, output=output,
                                                   time=dict(start=1, end=501), metadata=dict(exit=0)))
        self.n += 1
        self.part("step-finish", requestID=f"r{self.n}", tokens=dict(context=20, cache=dict(read=15, miss=5)),
                  **usage)

    def test_scope_phase_and_rechecks(self):
        read = ("read", {}, "<path>private</path>\n<type>file</type>\n[private#1]\n<content>\n7: privateFn()\n</content>")
        grep = ("fff_grep", {"query": "privateFn"}, "")
        check = ("bash", {"command": "bun test private.ts"}, "private")
        self.step(read, grep, cost=1, currency="USD")
        self.step(grep, read)
        self.step(("edit", {"filePath": "private"}, ""))
        self.step(grep, read, check, cost=1, currency="USD")
        self.step(check, cost=3, currency="CNY")
        result = audit(self.db, "s", 1, 3)
        self.assertNotIn("private", json.dumps(result))
        self.assertEqual(result["steps_by_phase"], dict(through_evidence=1, gap=1, action=1, after=2))
        self.assertEqual(result["usage_by_phase"]["after"]["miss"], 10)
        self.assertNotIn("cost", result["usage_by_phase"]["after"])
        first, gap, _, after, last = result["steps"]
        self.assertEqual(first["model_ms"], 300)
        self.assertIsNone(gap["model_ms"])
        self.assertEqual(result["unmatched_flights"], 1)
        self.assertNotIn("literal_seen_at", first["tools"][1])
        self.assertEqual(gap["tools"][0]["literal_seen_at"], 1)
        self.assertEqual(gap["tools"][1]["same_lines"], 1)
        self.assertNotIn("same_args_at", after["tools"][0])
        self.assertNotIn("overlap_at", after["tools"][1])
        self.assertEqual(last["tools"][0]["same_args_at"], 4)
        self.assertEqual(last["tools"][0]["hints"], ["check"])

    def test_partial_flight_and_retry(self):
        self.db.execute("drop table flight_request")
        self.part("step-start")
        self.part("tool", tool="bash", state={"status": "error"})
        self.part("retry")
        self.step(estimated=True)
        result = audit(self.db, "s", 0, 1)
        self.assertEqual(len(result["unassigned_tools"]), 1)
        self.assertIsNone(result["usage_by_phase"]["action"]["miss"])
        self.assertEqual(result["steps"][0]["tools"], [])
        with self.assertRaises(ValueError):
            audit(self.db, "s", 1, 3)


if __name__ == "__main__":
    unittest.main()
