"""Run with python -B script/test/ci_evidence_test.py, Python 3.10+."""
from pathlib import Path
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "seed" / "skill" / "diagnose"))
from ci_evidence import from_report, from_log, excerpt


class EvidenceTest(unittest.TestCase):
    def test_bun(self):
        row = from_log(b"##[group]test/a.test.ts:\r\nExpected: 1\r\nReceived: 2\r\n"
                       b" at test/a.test.ts:7:3\n(fail) check [1ms]\n1 tests failed:\n(fail) check [1ms]\n 1 fail\n")
        self.assertEqual(len(row["failures"]), 1)
        self.assertFalse(row["warnings"])
        self.assertIn("Received: 2", excerpt(row))
        self.assertIn("a.test.ts:7:3", excerpt(row))

    def test_unknown_and_inconsistent(self):
        for text in (b"build failed\n", b"2 fail", b"0 fail\n##[error]Process completed with exit code 1."):
            self.assertTrue(from_log(text)["warnings"])
        self.assertFalse(from_log(b"1 pass\n0 fail")["warnings"])

    def test_budget(self):
        row = from_log(("##[group]x.test.ts:\n" + "(fail) 中文\n ^ this test timed out\n" * 50 + "50 fail").encode())
        result = excerpt(row, 512)
        self.assertLessEqual(len(result.encode()), 512)
        self.assertIn("timed out", result)
        self.assertNotIn('"shown": 50', result)

    def test_junit(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "report.zip"
            with zipfile.ZipFile(path, "w") as archive:
                archive.writestr("x/junit.xml", '<testsuite><testcase name="wait" file="t.ts">'
                                 '<failure type="TimeoutError" message="test timed out"/></testcase></testsuite>')
                archive.writestr("another.txt", "ignored")
            self.assertIn("TimeoutError", excerpt(from_report(path)))
            bad = Path(directory) / "bad.xml"
            bad.write_text('<!DOCTYPE a><testsuite/>')
            with self.assertRaises(ValueError):
                from_report(bad)
            bad.write_text('<testsuites tests="4" failures="0"><testcase name="one"/></testsuites>')
            self.assertTrue(from_report(bad)["warnings"])


if __name__ == "__main__":
    unittest.main()
