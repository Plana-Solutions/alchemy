"""Check the published comparison against the archived Depot selections and results."""

import csv
import hashlib
import io
import json
import unittest
import zipfile
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent


class Evidence(unittest.TestCase):
    def test_comparison(self):
        archive = ROOT / "dev-evidence.zip"
        digest = (ROOT / "SHA256SUMS").read_text().split()[0]
        self.assertEqual(hashlib.sha256(archive.read_bytes()).hexdigest(), digest)
        with zipfile.ZipFile(archive) as bundle:
            for entry in bundle.read("SHA256SUMS").decode().splitlines():
                expected, name = entry.split("  ", 1)
                self.assertEqual(hashlib.sha256(bundle.read(name)).hexdigest(), expected, name)

            table = (ROOT / "comparison.csv").read_text(encoding="utf-8")
            self.assertEqual(table, bundle.read("comparison.csv").decode().replace("\r\n", "\n"))
            rows = list(csv.DictReader(io.StringIO(table)))
            self.assertEqual(len(rows), 386)
            self.assertEqual(len({r["scenario"] for r in rows}), 386)
            differences = [r for r in rows if r["Foreman dev"] != r["upstream dev"]]
            self.assertEqual(len(differences), 3)
            for mode, client, passed in (("official", "upstream", 341), ("product", "Foreman", 338)):
                column = client + " dev"
                self.assertEqual(Counter(r[column] for r in rows),
                                 {"passed": passed, "failed": 381 - passed, "timed-out": 5})
                for part in range(1, 9):
                    group = [r for r in rows if r["group"] == str(part)]
                    self.check_run(bundle, "results", mode, part, group, column)
                self.check_run(bundle, "kv0c0tt3kt", mode, 1, differences, client + " fresh rerun")
                for row in rows:
                    self.assertIn(row["group"], "1 2 3 4 5 6 7 8".split())
                    self.assertEqual(bool(row[client + " fresh rerun"]), row in differences)

    def check_run(self, bundle, folder, mode, part, rows, column):
        path = f"{folder}/dev-{mode}-{part}.zip"
        with zipfile.ZipFile(io.BytesIO(bundle.read(path))) as run:
            selection = json.loads(run.read("selection.json"))
            results = json.loads(run.read("results.json"))
        self.assertEqual((selection["MODE"], selection["PART"]), (mode, str(part)))
        expected = [(f"scenarios/{r['scenario']}.e2e.ts", r[column]) for r in rows]
        self.assertCountEqual(selection["list"], [name for name, _ in expected], path)
        self.assertCountEqual([(r["file"], r["status"]) for r in results], expected, path)


if __name__ == "__main__":
    unittest.main()
