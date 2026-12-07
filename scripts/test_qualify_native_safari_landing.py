import json
import os
import subprocess
import sys
import tempfile
import unittest

SCRIPT = os.path.join(os.path.dirname(os.path.realpath(__file__)), "qualify-native-safari-landing.py")


class QualifyNativeSafariLandingTest(unittest.TestCase):
    def test_dry_run_passes_on_repo_public_dir(self):
        proc = subprocess.run([sys.executable, SCRIPT, "--dry-run"], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, msg=proc.stdout + proc.stderr)
        lines = [line for line in proc.stdout.splitlines() if line.startswith("RESULT_JSON=")]
        self.assertEqual(len(lines), 1)
        payload = json.loads(lines[0].split("=", 1)[1])
        self.assertTrue(payload["dry_run"])
        self.assertEqual(len(payload["checks"]), 4)
        self.assertTrue(all(c["pass"] for c in payload["checks"]))

    def test_dry_run_fails_when_assets_missing_or_corrupt(self):
        with tempfile.TemporaryDirectory() as tmp:
            with open(os.path.join(tmp, "index.html"), "w", encoding="utf-8") as fh:
                fh.write("<html lang='fr'><head><title>Other</title></head><body></body></html>")
            proc = subprocess.run([sys.executable, SCRIPT, "--dry-run", "--source", tmp], capture_output=True, text=True, check=False)
            self.assertEqual(proc.returncode, 1, msg=proc.stdout + proc.stderr)
            lines = [line for line in proc.stdout.splitlines() if line.startswith("RESULT_JSON=")]
            payload = json.loads(lines[0].split("=", 1)[1])
            self.assertFalse(all(c["pass"] for c in payload["checks"]))

    def test_run_mode_refuses_non_darwin(self):
        if sys.platform == "darwin":
            self.skipTest("darwin host executes native Safari --run")
        proc = subprocess.run([sys.executable, SCRIPT, "--run"], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 2)
        self.assertIn("Native macOS Safari only", proc.stdout)


if __name__ == "__main__":
    unittest.main()
